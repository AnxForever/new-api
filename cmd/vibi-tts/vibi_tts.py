#!/usr/bin/env python3
"""Vibi TTS adapter for New API (Python port of cmd/vibi-tts).

New API posts an OpenAI speech request and expects HTTP 200 with audio bytes.
Vibi answers 202 with a task id, so this service submits, polls the history and
streams the finished MP3 back. It keeps a content-addressed cache, caps the
number of in-flight upstream jobs, and can fail over to a second upstream.

Only the standard library is used so the file can be dropped onto a host with a
plain python3 install.
"""

from __future__ import annotations

import argparse
import base64
import contextlib
import calendar
from email import policy
from email.parser import BytesParser
import hashlib
import hmac
import io
import json
import logging
import math
import os
import re
import shlex
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from http.client import HTTPException
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Callable

LOG = logging.getLogger("vibi-tts")

NEWAPI_DB_PATH = os.environ.get("NEWAPI_DB_PATH", "/opt/new-api/data/new-api.db").strip()
TOKEN_GROUP_TTL = 60
_token_group_lock = threading.Lock()
_token_group_cache: dict[str, tuple[float, str]] = {}

# api.vibi.pro intermittently answers 401 to a key it accepted a moment earlier,
# so one idempotent read is retried after this pause. Writes are never replayed.
AUTH_RETRY_DELAY = 0.5

# The deep health probe is a sample, not a verdict: a single 401 from the
# supplier says nothing about the account. Probe a few times inside one call,
# under a budget that stays well inside the monitor's 25 s timeout, and cache a
# failure only briefly so the next timer run looks again.
HEALTH_CACHE_SECONDS = 30.0
HEALTH_FAILURE_CACHE_SECONDS = 5.0
HEALTH_ATTEMPTS = 3
HEALTH_BUDGET_SECONDS = 15.0

MODEL_ALIASES = {
    "eleven-v4": "eleven_v4",
    # The same engine at the price a voice-library creator charges for
    # commercial use. Only this model may speak those voices.
    "eleven-v4-commercial": "eleven_v4",
    "eleven-v4-turbo": "eleven_v4_turbo",
    "eleven-v3": "eleven_v3",
    "eleven-v3-conversational": "eleven_v3_conversational",
    "eleven-multilingual-v2": "eleven_multilingual_v2",
    "eleven-flash-v2.5": "eleven_flash_v2_5",
    "eleven-turbo-v2.5": "eleven_turbo_v2_5",
    "eleven-turbo-v2": "eleven_turbo_v2",
    "eleven-flash-v2": "eleven_flash_v2",
}
# Vibi's current MiniMax models are selected independently from ElevenLabs
# models. Keep their identifiers exact for the upstream protocol.
MINIMAX_MODEL_IDS = frozenset(
    {
        "speech-2.8-hd",
        "speech-2.8-turbo",
        "speech-2.6-hd",
        "speech-2.6-turbo",
        "speech-2.5-hd-preview",
        "speech-2.5-turbo-preview",
        "speech-02-hd",
        "speech-02-turbo",
        "speech-01-hd",
        "speech-01-turbo",
    }
)
ENGLISH_ONLY_MODELS = frozenset({"eleven_turbo_v2", "eleven_flash_v2"})
MODEL_ALIASES.update({model_id: model_id for model_id in MINIMAX_MODEL_IDS})
# Clients that hardcode the OpenAI TTS model names still reach v4.
MODEL_ALIASES.update(
    {
        "tts-1": "eleven_v4_turbo",
        "tts-1-hd": "eleven_v4",
        "gpt-4o-mini-tts": "eleven_v4_turbo",
        # SillyTavern's OpenAI voice picker also offers the dated aliases.
        "tts-1-1106": "eleven_v4_turbo",
        "tts-1-hd-1106": "eleven_v4",
    }
)
# Text-to-speech only: the upstream's *_sts_v2 models are voice changers.
MODEL_ALIASES.update({value: value for value in list(MODEL_ALIASES.values())})

OFFICIAL_ELEVENLABS_BASE_URL = "https://api.elevenlabs.io"
OFFICIAL_ELEVENLABS_OUTPUT_FORMAT = "mp3_44100_128"
OFFICIAL_ELEVENLABS_MODEL_LIST_TTL = 300
# The audio-effects catalog changes about as rarely as the model list.
OFFICIAL_AUDIO_EFFECTS_TTL = 300
# One minted realtime-Scribe session bills the shared account by the hour; the
# duration cap bounds what a single token can spend before a reconnect.
OFFICIAL_REALTIME_SESSION_MIN_SECONDS = 60
OFFICIAL_REALTIME_SESSION_MAX_SECONDS = 1800
OFFICIAL_REALTIME_SESSION_DEFAULT_SECONDS = 900
OFFICIAL_ELEVENLABS_VOICE_TTL = 300
OFFICIAL_ELEVENLABS_VOICE_TIMEOUT = 5
OFFICIAL_ELEVENLABS_VOICE_ERROR_TTL = 30
# The catalog tops up the account listing with one detail request per known id.
# When the official API stalls, those requests stop returning at all, and the
# sweep would hold /v1/voices past every caller's timeout. Cap the whole sweep
# and answer with what arrived; the rest is filled in on a later page view.
OFFICIAL_VOICE_SWEEP_DEADLINE = 3.0
OFFICIAL_ACCOUNT_TTL = 20
# The account endpoints (/v1/user and its subscription) intermittently stall
# like /v1/voices does: the socket connects, then nothing arrives. The credit
# gate has to fail closed when it cannot read the balance, so a stalled probe
# must also fail *fast* — otherwise every official request waits out the full
# request timeout before the same 429.
OFFICIAL_ACCOUNT_TIMEOUT = 5.0
OFFICIAL_ACCOUNT_ERROR_TTL = 30
# The reads a synthesis needs (/v1/models, /v1/voices, /v1/user) stall together
# while POST /v1/text-to-speech keeps answering — measured 2026-11-19: every
# keyed GET silent for 20 s, POST 0.8 s with real audio. Paying that timeout
# once per request turned one synthesis into 50 s. After two consecutive
# transport failures the read side is treated as down for a minute and every
# probe answers immediately; a real answer (even a 4xx) closes it again.
OFFICIAL_READ_BREAKER_FAILURES = 2
OFFICIAL_READ_BREAKER_TTL = 60
# Accounts are pooled: one key per request, round-robin, and a key the
# upstream refuses (auth or quota) rests for a while instead of being retried
# on every call. A call that never reached the upstream is not charged, so
# moving it to the next key is safe; transport failures are not retried.
OFFICIAL_KEY_BLOCK_TTL = 300
OFFICIAL_KEY_FAILURE_STATUSES = frozenset({401, 402, 403})
# A voice that exists on one account only (an Instant Clone, a Voice Design
# creation) answers 404 on the other. That is not a broken key, so try the
# next account without resting it.
OFFICIAL_KEY_SWITCH_STATUSES = frozenset({404})
# 429 is ElevenLabs shedding load ("The system is experiencing heavy traffic")
# or one account's concurrency cap. The call was refused before it ran, so it
# is not charged: try the other account, and when every account is busy wait a
# moment and go round once more. Users used to get the English 429 verbatim on
# a request that usually succeeds a second later.
OFFICIAL_KEY_BUSY_STATUSES = frozenset({429})
OFFICIAL_BUSY_RETRY_DELAY = 1.5
OFFICIAL_BUSY_MESSAGE = (
    "官方语音这会儿太忙了（ElevenLabs 高峰限流，不是你操作的问题），"
    "已经自动换号重试过一轮。请等 10 秒左右再点一次生成；一直这样的话，"
    "可以先把令牌分组换成「语音-第三方」（免费）应急"
)
# Every bought account is out of service (dead or retired), so nothing official
# can speak until one is renewed or added. Saying so beats a bare "HTTP 503":
# the user learns it is not their mistake and that their voices are kept.
OFFICIAL_MAINTENANCE_MESSAGE = (
    "官方语音通道正在维护（官方账号续期中），不是你操作的问题，这次也不会扣费。"
    "你的官方克隆已经在第三方通道备好了一份：把令牌分组换成「语音-第三方」（维护期间免费），"
    "音色 ID 不用改就能接着用。官方维护好后原来的音色照常可用，不用重新克隆"
)
# eleven_v3 only accepts 0 / 0.5 / 1 for stability and answers 400 otherwise.
OFFICIAL_V3_STABILITY_STEPS = (0.0, 0.5, 1.0)
# Keep the last account voice listing across restarts: a restart during an
# outage used to blank the picker down to the compiled fallback until the
# account answered again.
OFFICIAL_VOICE_INDEX_FILE = "official-voices.json"
OFFICIAL_MIRROR_FILE = "official-mirrors.json"
# The pooled accounts are short-lived subscriptions bought and retired by
# hand. The registry records what the operator knows about each one (label,
# expiry, state, the team that bought it); a key with no entry is active.
#   spare     bought, held back: serves nothing new until promoted
#   active    the public pool
#   draining  about to lapse: voices it alone holds are copied away
#   retired   out of the pool by choice
#   dead      refused by the provider; its voices are rebuilt elsewhere
OFFICIAL_ACCOUNT_FILE = "official-accounts.json"
OFFICIAL_ACCOUNT_STATES = ("spare", "active", "draining", "retired", "dead")
OFFICIAL_ACCOUNT_OUT_OF_SERVICE = frozenset({"retired", "dead"})
OFFICIAL_ACCOUNT_DRAIN_DAYS = 7
# One refusal can be a provider hiccup; two probes in a row are not.
OFFICIAL_ACCOUNT_DEAD_STRIKES = 2
OFFICIAL_ACCOUNT_SWEEP_SPACING = 120
OFFICIAL_ACCOUNT_DRAIN_BATCH = 10
# A copy that keeps failing the voiceprint is retried on the next sweeps; the
# closest one is accepted when the old account is about to go or the retries
# run out, because a slightly drifted voice beats a lost one.
OFFICIAL_ACCOUNT_DRAIN_RETRIES = 2
OFFICIAL_ACCOUNT_DRAIN_URGENT = 2 * 24 * 3600
OFFICIAL_KEY_RE = re.compile(r"[A-Za-z0-9_\-]{20,128}")
# A team is named by the gateway (one shared package); the adapter only
# needs it to keep a team's voices on that team's accounts.
OFFICIAL_TEAM_RE = re.compile(r"[A-Za-z0-9_\-]{1,40}")
# The address a package member wants their own ElevenLabs account invited at.
# Deliberately narrow: it travels to ElevenLabs verbatim and is echoed back to
# the member who typed it, never to the rest of the team.
OFFICIAL_EMAIL_RE = re.compile(r"[A-Za-z0-9._%+\-]{1,64}@[A-Za-z0-9.\-]{1,190}\.[A-Za-z]{2,24}")
# A rebuilt clone must sound like the voice it replaces. Every live voice
# keeps a voiceprint: the same lines spoken twice by the original, embedded
# with a speaker model. A rebuild speaks them too and passes when it is as
# close to the original as two takes of either voice are to each other.
# Measured on five migrated clones: 0.957 against the original, 0.958 for
# the original against itself, 0.42 between different people.
VOICEPRINT_DIR = "fingerprint"
VOICEPRINT_MODEL = "eleven_v4"
VOICEPRINT_SETTINGS = {
    "stability": 0.5,
    "similarity_boost": 0.75,
    "style": 0.0,
    "use_speaker_boost": True,
}
VOICEPRINT_LINES = (
    ("daily", "你今天有没有好好吃饭？没有的话，我可要生气了哦。"),
    ("tender", "晚安呀，今天也辛苦了。记得早点睡，我会一直在这里陪着你。"),
    ("whisper", "[whispers] 过来一点……我只想说给你一个人听。"),
)
VOICEPRINT_ROUNDS = 2
VOICEPRINT_MARGIN = 0.02
VOICEPRINT_ATTEMPTS = 3
# Restores and mirrors answer the gateway, which waits 90 seconds; no new
# attempt starts after this much of it is spent.
VOICEPRINT_BUDGET = 40.0
VOICEPRINT_TIMEOUT = 60.0
# Voices the upstream asked to verify, learned from refused syntheses. Kept
# apart from the index so a listing refresh cannot erase what only a real
# speech call can reveal.
OFFICIAL_VOICE_FLAG_FILE = "official-voice-flags.json"
OFFICIAL_VOICE_INDEX_MAX_AGE = 7 * 24 * 3600
# A pronunciation dictionary belongs to one account, and the pool has several.
# Each dictionary is created on every configured key and the registry maps the
# site's id to the per-account upstream ids, so a speech call always sends the
# locator that belongs to the account rendering the voice.
OFFICIAL_DICTIONARY_INDEX_FILE = "official-dictionaries.json"
OFFICIAL_DICTIONARY_MAX_IDS = 3
OFFICIAL_DICTIONARY_MAX_RULES = 100
OFFICIAL_DICTIONARY_NAME_MAX = 40
# Creating a dictionary uploads a lexicon and then a rules update; like the
# clone upload it must finish well inside the gateway's 90 s proxy budget.
OFFICIAL_DICTIONARY_TIMEOUT = 60
# Community voices from the shared library become account voices when added,
# so each one spends a voice slot shared with user clones. The pool keeps a
# reserve for clones and refuses to curate past it.
OFFICIAL_LIBRARY_SLOT_RESERVE = 4
OFFICIAL_LIBRARY_SLOT_TTL = 30
OFFICIAL_LIBRARY_TIMEOUT = 60
# ElevenLabs speaks shared-library voices without adding them to the account:
# POST /v1/text-to-speech/<id> returns audio while GET /v1/voices/<id> answers
# 400 and the account listing omits the id. A user pasting an id from
# elevenlabs.io therefore looks like "not our voice" even though the official
# key can speak it. Such ids are looked up in the library before the official
# group rejects them, and the answer is remembered for a while: a hit stays
# usable, while a miss can flip once the author publishes the voice.
OFFICIAL_SHARED_VOICE_TTL = 300
OFFICIAL_SHARED_VOICE_MISS_TTL = 60
OFFICIAL_SHARED_VOICE_TIMEOUT = 20
# Library voices carry their creator's commercial-use rate ("rate": 1.0 is
# normal; custom voices go up to 3.0). This site sells one flat price per
# character, so anything above the normal rate spends more credits than the
# price covers and is refused with an explanation instead of sold at a loss.
OFFICIAL_SHARED_VOICE_MAX_RATE = 1.0001
# The flat price cannot cover a creator's extra rate, so the gateway sells
# those voices under a separate model priced at the same markup. The adapter
# only has to know which model that is and how much it pays for: a voice whose
# creator charges more than this still cannot be sold at a loss.
OFFICIAL_COMMERCIAL_MODEL = "eleven-v4-commercial"
OFFICIAL_COMMERCIAL_MAX_RATE = 3.0001
# Upstream ids are 20 characters; a shorter string is a name the client typed,
# and searching the library for it would only add a round trip.
OFFICIAL_SHARED_VOICE_MIN_ID = 16
DEFAULT_OFFICIAL_CREDITS_PER_CHAR = 0.5
DEFAULT_OFFICIAL_CREDIT_RESERVE = 2000
# Measured on the live account (2026-11-17): SFX 0.5s = 6 credits, music 3s =
# 200 credits. Voice Design does not report its cost, so reserve a conservative
# block for the three previews.
OFFICIAL_SOUND_CREDITS_PER_SECOND = 12
OFFICIAL_SOUND_MAX_SECONDS = 30.0
OFFICIAL_SOUND_MAX_CHARS = 1000
OFFICIAL_MUSIC_CREDITS_PER_SECOND = 67
OFFICIAL_MUSIC_MIN_MS = 3000
OFFICIAL_MUSIC_MAX_MS = 120000
OFFICIAL_MUSIC_MODELS = frozenset({"music_v1", "music_v2", "music_v2_5"})
OFFICIAL_VOICE_DESIGN_CREDITS = 2000
# Three auto-generated previews can exceed 1.4 MB (base64 audio).
OFFICIAL_VOICE_DESIGN_MAX_BYTES = 4 << 20
OFFICIAL_SOUND_TIMEOUT = 120
OFFICIAL_MUSIC_TIMEOUT = 300
OFFICIAL_VOICE_DESIGN_TIMEOUT = 120
# Must stay below the gateway's voice-proxy timeout (90 s). If the gateway
# gives up first it cannot tell "the adapter timed out" from "the clone was
# never submitted", and its retry advice costs the user another monthly edit
# even when the clone already exists upstream.
OFFICIAL_CLONE_TIMEOUT = 85
# Instant Voice Clone uploads a sample of up to MAX_VOICE_UPLOAD through the
# egress proxy, so it needs far longer than the JSON default.
OFFICIAL_ELEVENLABS_VOICE_SETTINGS = frozenset(
    {
        "stability",
        "similarity_boost",
        "style",
        "use_speaker_boost",
        "speed",
        "clone_strength",
    }
)

# Client pickers show `name` (Operit even appends the voice id), so the official
# English marketing sentence is too long on a phone. Keep the name first, then
# gender and the two qualities that matter most when choosing a voice.
OFFICIAL_VOICE_DISPLAY_NAMES = {
    "Adam": "Adam · 男声 · 强势坚定",
    "Alice": "Alice · 女声 · 清晰知性（英音）",
    "Bella": "Bella · 女声 · 明亮专业",
    "Bill": "Bill · 男声 · 睿智沉稳",
    "Brian": "Brian · 男声 · 低沉宽厚",
    "Callum": "Callum · 男声 · 沙哑狡黠",
    "Charlie": "Charlie · 男声 · 低沉热血（澳音）",
    "Chris": "Chris · 男声 · 亲和自然",
    "Daniel": "Daniel · 男声 · 稳重播音（英音）",
    "Eric": "Eric · 男声 · 沉稳可信",
    "George": "George · 男声 · 温暖叙事（英音）",
    "Harry": "Harry · 男声 · 粗犷战士",
    "Jamy": "Jamy · 女声 · 温柔讲述（中文）",
    "Jessica": "Jessica · 女声 · 活泼甜美",
    "Laura": "Laura · 女声 · 俏皮元气",
    "Liam": "Liam · 男声 · 活力自信",
    "Lily": "Lily · 女声 · 丝滑优雅（英音）",
    "Matilda": "Matilda · 女声 · 专业明快",
    "River": "River · 中性 · 松弛平和",
    "Roger": "Roger · 男声 · 慵懒磁性",
    "Sarah": "Sarah · 女声 · 成熟安心",
    "Will": "Will · 男声 · 轻松随和",
    # Chinese voices added from the shared library (2026-11-18): the official
    # group had almost no Mandarin voices, so new users defaulting to it kept
    # picking a Chinese third-party voice and getting a 400.
    "Anna Su": "Anna · 女声 · 亲切活泼（中文·台湾腔）",
    "Stacy": "Stacy · 女声 · 甜美可爱（中文）",
    "Yun": "Yun · 女声 · 优雅温柔（中文）",
    "Stella Gu": "Stella · 女声 · 高冷疏离（中文）",
    "Mingyao Ye": "Mingyao · 女声 · 悲伤哭腔（中文）",
    "Helen Sun": "Helen · 女声 · 知性讲解（中文）",
    "Chloe Chan": "Chloe · 女声 · 元气快嘴（粤语）",
    "Sage": "Sage · 女声 · 舒缓治愈（中文）",
    "James Gao": "James Gao · 男声 · 沉稳亲和（中文）",
    "Adam Li": "Adam Li · 男声 · 低沉稳重（中文）",
    "Evan Zhao": "Evan · 男声 · 温暖可信（中文）",
    "Jason Chen": "Jason · 男声 · 低沉磁性（中文）",
    "Martin Li": "Martin · 男声 · 沙哑严肃（中文）",
    "Haoran": "Haoran · 男声 · 广告旁白（中文）",
    "LiuPing": "LiuPing · 男声 · 清晰播音（中文）",
    "Yu": "Yu · 男声 · 阳光活力（中文·台湾腔）",
}
# ElevenLabs's published voice names — the names in their docs and in every
# client's picker. A client written against the official docs sends one of
# these instead of an id, so each maps to the id that actually synthesizes on
# this account. Checked one by one against the live account (GET
# /v1/voices/{id} plus a synth per id): every id below answers with audio.
# Patrick, Grace and Mimi are absent on purpose — their documented ids answer
# 404 voice_not_found here, and an alias to a different voice would silently
# bill the user for the wrong person. See OFFICIAL_VOICE_UNAVAILABLE.
OFFICIAL_VOICE_NAME_ALIASES = {
    "Rachel": "21m00Tcm4TlvDq8ikWAM",
    "Domi": "AZnzlk1XvdvUeBnXmlld",
    "Bella": "hpp4J3VqNfWAUOO0d1Us",
    "Antoni": "ErXwobaYiN019PkySvjV",
    "Elli": "MF3mGyEYCl7XYWbV9V6O",
    "Josh": "TxGEqnHWrfWFTfGW9XjX",
    "Arnold": "VR6AewLTigWG4xSOukaG",
    "Adam": "pNInz6obpgDQGcFmaJgB",
    "Sam": "yoZ06aMxZJJ28mfd3POQ",
    "Charlotte": "XB0fDUnXU5powFXDhCwa",
    "Emily": "LcfcDJNUP1GQjkzn1xUU",
    "Drew": "29vD33N1CtxCmqQRPOHJ",
    "Paul": "5Q0t7uMcjvnagumLfvZi",
    "Clyde": "2EiwWnXFnvU5JabPnv8n",
    "Dave": "CYw3kZ02Hs0563khs1Fj",
    "Fin": "D38z5RcWu1voky8WS1ja",
    "James": "ZQe5CZNOzWyzPSCn5a3c",
    "Glinda": "z9fAnlkpzviPz146aGWa",
    "Michael": "flq6f7yk4E4fJM5XTYuZ",
    "Freya": "jsCqWAovK2LkecY7zXl4",
    "Thomas": "GBv7mTt0atIp3Br8iCZE",
    "Aria": "9BWtsMINqrJLrRacOk9x",
    "Sarah": "EXAVITQu4vr4xnSDxMaL",
    "Roger": "CwhRBWXzGAHq8TQ4Fs17",
    "Laura": "FGY2WhTYpPnrIDTdsKH5",
    "Charlie": "IKne3meq5aSn9XLyUdCD",
    "George": "JBFqnCBsd6RMkjVDRZzb",
    "Callum": "N2lVS1w4EtoT3dr4eOWO",
    "River": "SAz9YHcvj6GT2YYXdXww",
    "Harry": "SOYHLrjzK2X1ezoPC6cr",
    "Liam": "TX3LPaxmHKxFdv7VOQHJ",
    "Alice": "Xb7hH8MSUJpSbSDYk0k2",
    "Matilda": "XrExE9yKIg1WjnnlVkGX",
    "Will": "bIHbv24MWmeRgasZH58o",
    "Jessica": "cgSgspJ2msm6clMCkdW9",
    "Eric": "cjVigY5qzO86Huf0OWal",
    "Chris": "iP95p4xoKVk53GoZ742B",
    "Brian": "nPczCjzI2devNBz1zQrb",
    "Daniel": "onwK4e9ZLuTAKqWW03F9",
    "Lily": "pFZP5JQG7iQjIQuC4Bku",
    "Bill": "pqHfZKP75CvOlQylNhV4",
}
# Voices the official docs name but this account cannot speak. The documented
# ids answer 404 voice_not_found, and pointing the name at some other id would
# bill the user for a different person without telling them — so these stay
# unsupported and get their own error, which names them instead of leaving the
# caller staring at a generic "voice not in list".
OFFICIAL_VOICE_UNAVAILABLE = frozenset({"Patrick", "Grace", "Mimi"})
# Clients differ in case ("rachel", "RACHEL", "Rachel"); the official names are
# all ASCII, so one lowercase table covers every spelling without touching the
# Vibi display-name lookup that follows it.
OFFICIAL_VOICE_ALIAS_LOWER = {
    name.lower(): voice_id for name, voice_id in OFFICIAL_VOICE_NAME_ALIASES.items()
}
# Official ids this account can synthesize even though GET /v1/voices does not
# list them. The listing returns only 25 of the library voices (Rachel, Domi,
# Aria, Emily, ... are absent while every one of them returns audio), so a
# documented id must not be read as "not official" just because it is missing.
OFFICIAL_LIBRARY_VOICE_IDS = frozenset(OFFICIAL_VOICE_NAME_ALIASES.values())
# Reverse map, so a catalog entry that has to keep the id the client asked for
# can still carry the published name next to the account's own.
OFFICIAL_VOICE_ID_NAMES = {
    voice_id: name for name, voice_id in OFFICIAL_VOICE_NAME_ALIASES.items()
}

MODEL_LIMITS = {
    "eleven_v4": 10000,
    "eleven_v4_turbo": 10000,
    "eleven_v3": 5000,
    "eleven_v3_conversational": 5000,
    "eleven_multilingual_v2": 10000,
    "eleven_flash_v2_5": 40000,
    "eleven_turbo_v2_5": 40000,
    "eleven_turbo_v2": 30000,
    "eleven_flash_v2": 30000,
}
# Vibi has not published per-MiniMax-model character caps; apply the existing
# conservative default until those limits are documented.
MODEL_LIMITS.update({model_id: 10000 for model_id in MINIMAX_MODEL_IDS})
# OpenAI voice names mapped to curated ElevenLabs voices (Mandarin-first).
VOICE_PRESETS = {
    "alloy": {"id": "El018FmI047NtSsCfyrY", "name": "Nina · 甜系少女", "gender": "female"},
    "echo": {"id": "TOqw2KMUcZIpRjRBCzgG", "name": "小凡 · 温柔少年", "gender": "male"},
    "fable": {"id": "4AfodMgwXps9oZFhHzoj", "name": "Yun · 播音女声", "gender": "female"},
    "onyx": {"id": "DowyQ68vDpgFYdWVGjc3", "name": "Jason · 低沉磁性", "gender": "male"},
    "nova": {"id": "ByhETIclHirOlWnWKhHc", "name": "珊珊 · 活力少女", "gender": "female"},
    "shimmer": {"id": "gU2KtIu9OZWy3KqiqNj6", "name": "婷婷 · 温柔甜美", "gender": "female"},
    "ash": {"id": "lt7GBaCoAHWbT7JSZ5Xs", "name": "星河 · 温暖磁性", "gender": "male"},
    "ballad": {"id": "hZTuv9Zqrq4yHYrEmF1r", "name": "Adam · 沉稳旁白", "gender": "male"},
    "coral": {"id": "NIqnuIdrAT3LLSSxN05L", "name": "Yoko · 治愈女声", "gender": "female"},
    "sage": {"id": "4NQthjVhIGGVfL3Si000", "name": "小宸 · 温柔台腔", "gender": "female"},
    "verse": {"id": "Z5oklYidFFuqcVQNGzYK", "name": "阿曼 · 轻柔 ASMR", "gender": "male"},
    "girlfriend": {"id": "El018FmI047NtSsCfyrY", "name": "女友 · 甜系少女", "gender": "female"},
    "boyfriend": {"id": "TOqw2KMUcZIpRjRBCzgG", "name": "男友 · 温柔少年", "gender": "male"},
    "asmr": {"id": "Z5oklYidFFuqcVQNGzYK", "name": "ASMR · 耳语男声", "gender": "male"},
    "anime": {"id": "BT0SH7Hb8NRPpT5xbCgg", "name": "Lulu · 活泼动漫", "gender": "female"},
}
# ElevenLabs voice ids are short alphanumeric strings; MiniMax clones are
# UUIDs, so hyphens have to be accepted here or a cloned voice silently falls
# back to the default one. The lower bound is three because the official docs
# and every client picker also use short names as ids ("Adam", "Bella"), and
# /v1/text-to-speech/{id} is documented to take either.
VOICE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{2,63}$")
CLONE_ID_RE = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.I
)
# Site pronunciation dictionaries get a uuid from the gateway; the adapter maps
# it to the upstream object each pooled account holds.
DICTIONARY_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{7,39}$")
# ElevenLabs treats square-bracketed text as delivery/emotion instructions.
# Use the same shape for routing: tagged text needs the official API, while
# untagged text can stay on the cheaper Vibi path.
AUDIO_TAG_RE = re.compile(r"\[[^\[\]\r\n]{1,64}\]")
# The official engine only understands English tags in square brackets. Users
# write Chinese/full-width variants, so normalise the common ones instead of
# rejecting the request. Unknown brackets are left as ordinary text.
AUDIO_TAG_ALIASES = {
    "笑": "laughs",
    "笑声": "laughs",
    "大笑": "laughs",
    "笑出声": "laughs",
    "咯咯笑": "giggles",
    "叹气": "sighs",
    "叹息": "sighs",
    "低语": "whispers",
    "耳语": "whispers",
    "小声": "whispers",
    "轻声": "whispers",
    "哭": "crying",
    "哭泣": "crying",
    "抽泣": "crying",
    "呜咽": "crying",
    "喊": "shouting",
    "大喊": "shouting",
    "喊叫": "shouting",
    "吼": "shouting",
    "尖叫": "screams",
    "喘气": "gasps",
    "吸气": "gasps",
    "呻吟": "groans",
    "清嗓": "clears throat",
    "清嗓子": "clears throat",
}
AUDIO_TAG_ENGLISH = frozenset(
    {
        "laughs",
        "giggles",
        "sighs",
        "whispers",
        "crying",
        "shouting",
        "screams",
        "gasps",
        "groans",
        "clears throat",
    }
)
AUDIO_TAG_BRACKET_RE = re.compile(
    r"[\[【（(]([^\[\]【】（）()\r\n]{1,32})[\]】）)]"
)


def has_audio_tags(text: str) -> bool:
    """True when text carries a delivery tag the official engine understands.

    Chinese scripts routinely use brackets as speaker labels or narration
    marks — [旁白]、[林晚]、[第一幕] — and every one of those used to count as a
    delivery tag, so ordinary Chinese text was rejected with "Audio tags
    require an official voice" on the Chinese voices. Only brackets the
    official engine actually knows are instructions; the rest stay text.
    Call this after normalize_audio_tags, which rewrites the known Chinese
    forms to their English equivalents.
    """
    for match in AUDIO_TAG_RE.finditer(text or ""):
        inner = match.group(0)[1:-1].strip().lower()
        if inner in AUDIO_TAG_ENGLISH or inner in AUDIO_TAG_ALIASES:
            return True
    return False


def strip_audio_tags(text: str) -> str:
    """Remove the recognised delivery tags and keep every other bracket.

    A removed tag leaves a space only between two Latin words; between CJK
    characters and at either edge it disappears, so the sentence reads the way
    the user typed it instead of picking up a stray space.
    """
    text = text or ""
    pieces: list[str] = []
    cursor = 0
    for match in AUDIO_TAG_RE.finditer(text):
        inner = match.group(0)[1:-1].strip()
        if inner.lower() not in AUDIO_TAG_ENGLISH and inner not in AUDIO_TAG_ALIASES:
            continue
        before = text[match.start() - 1] if match.start() > 0 else ""
        after = text[match.end()] if match.end() < len(text) else ""
        pieces.append(text[cursor:match.start()])
        if before.isascii() and before.isalnum() and after.isascii() and after.isalnum():
            pieces.append(" ")
        cursor = match.end()
    pieces.append(text[cursor:])
    return "".join(pieces)


def normalize_audio_tags(text: str) -> str:
    """Map Chinese/full-width audio tags to the official `[english]` form."""
    if not text:
        return text

    def replace(match: re.Match) -> str:
        inner = match.group(1).strip()
        mapped = AUDIO_TAG_ALIASES.get(inner)
        if mapped:
            return f"[{mapped}]"
        lowered = inner.lower()
        if lowered in AUDIO_TAG_ENGLISH:
            return f"[{lowered}]"
        return match.group(0)

    return AUDIO_TAG_BRACKET_RE.sub(replace, text)


def validate_official_speech_text(text: str, model: str) -> None:
    """Validate normalized text before submitting official speech."""
    if model not in OFFICIAL_TAG_MODELS and has_audio_tags(text):
        raise SpeechInputError(
            "Audio tags are supported on eleven-v3, eleven-v4 "
            "and eleven-v4-turbo"
            "（音频标签只支持这三个模型）"
        )
    if not strip_audio_tags(text).strip():
        raise SpeechInputError(
            "Audio tags need text to speak（只有标签、没有要朗读的文本）"
        )


# Vibi reports most queue-side failures with a generic "please try again"
# message; those are worth retrying. Errors such as an unknown voice or text
# over the model limit are deterministic, and resubmitting only burns time.
TRANSIENT_TASK_ERROR_RE = re.compile(
    r"try again|temporar|timed? out|timeout|rate.?limit|too many|busy|"
    r"internal|unavailable|overload|upstream",
    re.I,
)
TRANSIENT_STATUS_RE = re.compile(r"status (?:429|5\d\d)\b")

# Cloned voices live in the upstream's MiniMax provider, which needs its own
# model id and provider flag; the ElevenLabs model aliases do not apply.
MINIMAX_PROVIDER = "minimax"
MINIMAX_MODEL = "speech-2.8-hd"
# MiniMax rejects the ElevenLabs tuning keys but supports these instead.
MINIMAX_SETTINGS = ("speed", "pitch", "vol")
# CapCut understands speed and pitch; volume is not part of its API.
CAPCUT_SETTINGS = ("speed", "pitch")
CAPCUT_MODEL = "capcut"
# The official API documents audio tags for v3, v4 and v4 Turbo. Older models
# either ignore the brackets or read the tag word aloud, so reject them here.
OFFICIAL_TAG_MODELS = frozenset({"eleven_v3", "eleven_v4", "eleven_v4_turbo"})
MODEL_ALIASES[CAPCUT_MODEL] = CAPCUT_MODEL
MODEL_LIMITS[CAPCUT_MODEL] = 10000

# Upstream returns language names (the web UI's language tags) rather than
# codes. MiniMax accepts short codes, so translate the common ones and fall
# back to the adapter-wide default when the tag is unknown.
LANGUAGE_CODES = {
    "english": "en",
    "american english": "en",
    "british english": "en",
    "chinese": "zh",
    "chinese (mandarin)": "zh",
    "mandarin": "zh",
    "cantonese": "yue",
    "japanese": "ja",
    "korean": "ko",
    "vietnamese": "vi",
    "thai": "th",
    "indonesian": "id",
    "malay": "ms",
    "filipino": "fil",
    "spanish": "es",
    "french": "fr",
    "german": "de",
    "italian": "it",
    "portuguese": "pt",
    "russian": "ru",
    "ukrainian": "uk",
    "polish": "pl",
    "dutch": "nl",
    "turkish": "tr",
    "arabic": "ar",
    "persian": "fa",
    "hebrew": "he",
    "hindi": "hi",
    "tamil": "ta",
    "urdu": "ur",
    "greek": "el",
    "czech": "cs",
    "slovak": "sk",
    "slovenian": "sl",
    "croatian": "hr",
    "bulgarian": "bg",
    "romanian": "ro",
    "hungarian": "hu",
    "swedish": "sv",
    "danish": "da",
    "finnish": "fi",
    "norwegian": "no",
    "nynorsk": "no",
    "catalan": "ca",
    "afrikaans": "af",
    "chinese (cantonese)": "yue",
}


def language_code_for(tag: str, default: str) -> str:
    name = (tag or "").strip().lower()
    if not name:
        return default
    code = LANGUAGE_CODES.get(name)
    if code:
        return code
    first = name.split(" (", 1)[0].strip()
    return LANGUAGE_CODES.get(first, default)


def normalize_language(raw: str) -> str:
    """Accept a short code or an upstream language label, return a short code."""
    value = (raw or "").strip()
    if not value:
        return ""
    # Labels such as "English" are short enough to look like codes, so consult
    # the name map first; otherwise the upstream would receive a label where it
    # expects a code.
    code = LANGUAGE_CODES.get(value.lower())
    if code:
        return code
    if re.fullmatch(r"[A-Za-z][A-Za-z-]{1,9}", value):
        return value
    raise ValueError("invalid language_code")


FISH_LANGUAGE_NAMES = {
    "en": "english",
    "zh": "chinese",
    "yue": "cantonese",
    "ja": "japanese",
    "ko": "korean",
    "vi": "vietnamese",
    "th": "thai",
    "id": "indonesian",
    "ms": "malay",
    "fil": "filipino",
    "es": "spanish",
    "fr": "french",
    "de": "german",
    "it": "italian",
    "pt": "portuguese",
    "ru": "russian",
    "uk": "ukrainian",
    "pl": "polish",
    "nl": "dutch",
    "tr": "turkish",
    "ar": "arabic",
    "fa": "persian",
    "he": "hebrew",
    "hi": "hindi",
    "ta": "tamil",
    "ur": "urdu",
    "el": "greek",
    "cs": "czech",
    "sk": "slovak",
    "sl": "slovenian",
    "hr": "croatian",
    "bg": "bulgarian",
    "ro": "romanian",
    "hu": "hungarian",
    "sv": "swedish",
    "da": "danish",
    "fi": "finnish",
    "no": "norwegian",
    "ca": "catalan",
    "af": "afrikaans",
}


def fish_text_language(text: str, requested: str | None = None) -> str:
    """Pick the text's script language, keeping a matching regional hint."""
    if re.search(r"[぀-ヿ]", text):
        detected = "ja"
    elif re.search(r"[가-힯]", text):
        detected = "ko"
    elif re.search(r"[一-鿿]", text):
        detected = "zh"
    elif re.search(r"[Ѐ-ӿ]", text):
        detected = "ru"
    elif re.search(r"[؀-ۿ]", text):
        detected = "ar"
    elif re.search(r"[ऀ-ॿ]", text):
        detected = "hi"
    elif re.search(r"[เ-๿]", text):
        detected = "th"
    elif re.search(r"[א-ת]", text):
        detected = "he"
    elif re.search(r"[Α-ω]", text):
        detected = "el"
    elif re.search(r"[A-Za-z]", text):
        detected = "en"
    else:
        detected = ""
    hint = (requested or "").strip().replace("_", "-")
    if not detected:
        return hint
    if hint:
        base = hint.split("-", 1)[0].lower()
        if base == detected or (detected == "zh" and base in ("zh", "yue", "ja")):
            return hint
    return detected


def fish_voice_tags(labels: dict | None, languages=()) -> list[str]:
    """Build Fish's free-form voice tags from site labels and inferred languages."""
    labels = labels or {}
    tags: list[str] = []
    inferred = [str(item).strip() for item in languages if str(item).strip()]
    raw_languages = inferred or [str(labels.get("language") or labels.get("language_tag") or "")]
    for raw in raw_languages:
        if not raw:
            continue
        try:
            code = normalize_language(raw).lower()
        except ValueError:
            code = raw.lower()
        base = code.split("-", 1)[0]
        tag = FISH_LANGUAGE_NAMES.get(base) or re.sub(r"[^a-z0-9]+", "-", code).strip("-")
        if tag and tag not in tags:
            tags.append(tag)
    gender = str(labels.get("gender") or "").strip().lower()
    gender = {
        "女": "female",
        "女声": "female",
        "男": "male",
        "男声": "male",
    }.get(gender, gender)
    if gender in ("female", "male", "neutral") and gender not in tags:
        tags.append(gender)
    accent = re.sub(r"[^a-z0-9]+", "-", str(labels.get("accent") or "").lower()).strip("-")
    if accent and accent not in tags:
        tags.append(accent)
    return tags


def minimax_library_voice(item: dict) -> dict | None:
    """Normalise an upstream MiniMax system voice to the library shape.

    MiniMax tags everything into one ordered list: language, region, gender,
    age and use cases. Split it so the studio's label formatter can render the
    same fields it already shows for ElevenLabs voices.
    """
    voice_id = str(item.get("voice_id") or "").strip()
    if not voice_id:
        return None
    tags = [str(tag).strip() for tag in (item.get("tag_list") or []) if str(tag).strip()]
    language = tags[0] if tags else ""
    gender = age = accent = ""
    use_cases: list[str] = []
    for index, tag in enumerate(tags[1:], start=1):
        lowered = tag.lower()
        if lowered in MINIMAX_GENDERS and not gender:
            gender = tag
        elif lowered in MINIMAX_AGES and not age:
            age = tag
        elif index == 1 and not accent:
            accent = tag
        else:
            use_cases.append(tag)
    return {
        "voice_id": voice_id,
        "name": str(item.get("voice_name") or voice_id),
        "description": str(item.get("description") or ""),
        "preview_url": str(item.get("sample_audio") or ""),
        "labels": {
            "gender": gender,
            "language": language,
            "accent": accent,
            "age": age,
            "use_case": " / ".join(use_cases),
        },
        "source": "minimax",
        "provider": "minimax",
    }


CAPCUT_LANGUAGE_NAMES = {
    "zh": "Chinese",
    "en": "English",
    "id": "Indonesian",
    "ja": "Japanese",
    "pt": "Portuguese",
    "es": "Spanish",
    "th": "Thai",
    "vi": "Vietnamese",
}


def capcut_library_voice(item: dict) -> dict | None:
    """Normalise a CapCut system voice.

    CapCut previews are served by the upstream with the account key, so they
    cannot be played in the browser directly. The adapter serves them through
    its own preview route and flags the item so New API can point at the
    authenticated proxy.
    """
    voice_id = str(item.get("voice_id") or "").strip()
    if not voice_id:
        return None
    code = str(item.get("language") or "").strip().lower()
    tags = [str(tag).strip() for tag in (item.get("tags") or []) if str(tag).strip()]
    return {
        "voice_id": voice_id,
        "name": str(item.get("name") or voice_id),
        "description": str(item.get("platform") or ""),
        "preview_url": "",
        "preview_proxied": True,
        "labels": {
            "gender": str(item.get("gender") or ""),
            "language": CAPCUT_LANGUAGE_NAMES.get(code, code),
            "accent": str(item.get("accent") or ""),
            "age": str(item.get("age") or ""),
            "use_case": " / ".join(tags),
        },
        "source": "capcut",
        "provider": "capcut",
    }



USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
MAX_BODY = 1 << 20
MAX_VOICE_DESIGN_BODY = 16 << 20
MAX_UPSTREAM_JSON = 16 << 20
MAX_AUDIO = 32 << 20
MAX_VOICE_UPLOAD = 20 << 20
# Dubbing accepts uploads up to 2 GB in 50 MB chunks; streaming a whole chunk
# through the adapter is fine, but anything larger is rejected outright.
MAX_UPLOAD = 64 << 20
MAX_RESULT_FILE = 512 << 20
# The cloned-voice list is optional decoration for the catalog; never let a
# slow upstream (or the egress proxy) hold /v1/voices past this deadline.
VOICE_LIST_TIMEOUT = 8
# Browsing the ElevenLabs libraries is optional as well: the shared catalog can
# take 10s+ through the egress proxy, so allow a longer deadline and keep
# results for an hour. The studio reuses these lists across sessions.
LIBRARY_TIMEOUT = 25
LIBRARY_CACHE_TTL = 3600
LIBRARY_CACHE_MAX = 64
FISH_PREVIEW_CACHE_TTL = 300
FISH_PREVIEW_CACHE_MAX = 64
LIBRARY_SOURCES = {
    "default": "/v1/default-voices",
    "shared": "/v1/shared-voices",
    "minimax": "/v1/minimax/system-voices",
    "capcut": "/v1/capcut/system-voices",
}
# MiniMax system voices are numeric (15 digits), while ElevenLabs ids and
# cloned MiniMax UUIDs are alphanumeric; the shape tells the providers apart.
SYSTEM_VOICE_RE = re.compile(r"^\d{10,20}$")
MINIMAX_GENDERS = {"female", "male"}
MINIMAX_AGES = {"young", "middle-aged", "old", "child"}

# Async task families exposed by the upstream. Each owns a detail endpoint, an
# optional retry endpoint and a delete endpoint; the adapter proxies all three
# so New API never talks to the provider directly.
TASK_ROUTES = {
    "tts": {
        "list": "/v1/history",
        "detail": "/v1/history/{id}",
        "retry": "/v1/history/{id}/retry",
        "delete": "/v1/history/{id}",
        "files": {"audio": "audio_url", "srt": "srt_url"},
    },
    "stt": {
        "list": "/v1/speech-to-text",
        "detail": "/v1/speech-to-text/{id}",
        "retry": None,
        "delete": "/v1/speech-to-text/{id}",
        "files": {},
    },
    "dubbing": {
        "list": "/v1/aidubbing/history",
        "detail": "/v1/aidubbing/history/{id}",
        "retry": "/v1/aidubbing/history/{id}/retry",
        "delete": "/v1/aidubbing/history/{id}",
        "files": {"audio": "audio_url", "srt": "srt_url"},
    },
    "changer": {
        "list": "/v1/voice-changer/history",
        "detail": "/v1/voice-changer/history/{id}",
        "retry": "/v1/voice-changer/history/{id}/retry",
        "delete": "/v1/voice-changer/history/{id}",
        "files": {"audio": "audio_url"},
    },
}
# Unary POST proxies: the body is either JSON or raw multipart.
# Local-only official endpoints; nginx never proxies the adapter's 8090 port,
# so these are reachable only from New API on the same host.
OFFICIAL_MEDIA_ROUTES = frozenset(
    {
        "/v1/sound-generation",
        "/v1/music",
        "/v1/text-to-voice/design",
        "/v1/text-to-voice/remix",
        "/v1/text-to-voice",
        "/v1/realtime-stt-token",
    }
)
# Upload endpoints the upstream reseller does not offer (it answers 405), so
# they go straight to the official account. All take multipart bodies, which
# this adapter forwards verbatim; the response type follows the Content-Type the
# upstream returns (audio for isolation, JSON for alignment and the watermark
# check). Isolation routinely takes 100+ seconds on a ten-second clip, hence its
# own timeout.
OFFICIAL_UPLOAD_ROUTES = {
    "/v1/audio-isolation": ("/v1/audio-isolation", 180.0),
    "/v1/forced-alignment": ("/v1/forced-alignment", 60.0),
    # Content provenance is in beta and the check itself is free upstream; the
    # credit gate below only asks that the account can pay at all.
    "/v1/content-provenance/watermark": (
        "/v1/content-provenance/watermark",
        60.0,
    ),
}

# Official features that can be taken off sale by name in
# OFFICIAL_PAUSED_FEATURES (comma separated). A paused route answers 503 with a
# Chinese sentence; the gateway refunds the reserved quota on any non-audio
# answer and shows the sentence to the caller.
OFFICIAL_PAUSABLE_FEATURES = {
    "music": ("/v1/music", "音乐生成"),
    "audio-isolation": ("/v1/audio-isolation", "人声分离"),
    "sound-generation": ("/v1/sound-generation", "音效生成"),
}

PROXY_ROUTES = {
    "dialogue": ("/v1/dialogue", "json"),
    "speech-to-text": ("/v1/speech-to-text", "multipart"),
    "aidubbing/upload/init": ("/v1/aidubbing/upload/init", "json"),
    "aidubbing/upload/chunk": ("/v1/aidubbing/upload/chunk", "multipart"),
    "aidubbing/upload/complete": ("/v1/aidubbing/upload/complete", "multipart"),
    "voice-changer": ("/v1/voice-changer", "multipart"),
}


GENVOICE_VOICE_PREFIX = "gvo_"
GENVOICE_TASK_PREFIX = "gvt_"
SUPPLIER_ID_RE = re.compile(r"[A-Za-z0-9_-]{8,60}")

# 语音-官方 speaks on Fish Audio while the ElevenLabs pool is empty. A voice
# is cloned there once from the sample under OFFICIAL_CLONE_DIR and the
# clone is remembered; FISH_VOICE_PREFIX names a Fish reference id directly.
# Official requests never fall back to the third-party speech route.
FISH_VOICE_PREFIX = "fish_"
FISH_TIMEOUT = 180.0
FISH_CLONE_RETRY_SECONDS = 600.0


def supplier_id(value, prefix):
    if not isinstance(value, str) or not value.startswith(prefix):
        return None
    raw = value[len(prefix):]
    if not SUPPLIER_ID_RE.fullmatch(raw):
        raise ValueError("invalid supplier resource ID")
    return raw


def tag_supplier_response(status, payload, prefix, fields):
    if not prefix or not 200 <= status < 300 or not payload:
        return status, payload
    result = json.loads(payload)
    if not isinstance(result, dict):
        raise ValueError("invalid supplier response")
    for field in fields:
        if isinstance(result.get(field), str) and SUPPLIER_ID_RE.fullmatch(result[field]):
            result[field] = prefix + result[field]
    return status, json.dumps(result).encode()


VOICE_BLOB_SEP = "~s~"
VOICE_BLOB_ERROR = (
    "音色后面带的设置读不出来（可能复制得不完整）。"
    "音色那一栏只填音色 ID 或名字，然后再生成一次"
)


def split_voice_param(raw: str) -> tuple[str, dict]:
    """New API drops unknown body fields, so settings ride inside `voice`."""
    if VOICE_BLOB_SEP not in raw:
        return raw, {}
    token, blob = raw.split(VOICE_BLOB_SEP, 1)
    if not token or len(blob) > 1024:
        raise ValueError(VOICE_BLOB_ERROR)
    try:
        padded = blob + "=" * (-len(blob) % 4)
        data = json.loads(base64.urlsafe_b64decode(padded.encode()))
    except (ValueError, TypeError):
        raise ValueError(VOICE_BLOB_ERROR)
    if not isinstance(data, dict):
        raise ValueError(VOICE_BLOB_ERROR)
    return token, data


def normalize_voice_settings(raw, provider: str = "elevenlabs") -> dict:
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise ValueError("voice_settings must be an object")
    out = {}
    for key in ("stability", "similarity_boost", "style"):
        if key in raw:
            try:
                value = float(raw[key])
            except (TypeError, ValueError):
                raise ValueError(f"{key} must be a number")
            if not 0.0 <= value <= 1.0:
                raise ValueError(f"{key} must be between 0 and 1")
            out[key] = round(value, 3)
    if "use_speaker_boost" in raw:
        out["use_speaker_boost"] = bool(raw["use_speaker_boost"])
    if raw.get("speed") is not None:
        try:
            speed = float(raw["speed"])
        except (TypeError, ValueError):
            raise ValueError("speed must be a number")
        speed_limits = (0.5, 2.0) if provider in ("minimax", "capcut", "fish") else (0.7, 1.2)
        # Out-of-range speeds are clamped instead of rejected: clients like Operit
        # send 0.25-4.0, and a hard 400 for "too fast" is worse than speaking at
        # the limit. Only a non-numeric speed is still a caller error.
        out["speed"] = round(min(speed_limits[1], max(speed_limits[0], speed)), 3)
    # MiniMax/CapCut accept pitch and volume; ElevenLabs ignores them, so they
    # are validated here and only forwarded for the MiniMax provider.
    if raw.get("pitch") is not None:
        try:
            pitch = int(raw["pitch"])
        except (TypeError, ValueError):
            raise ValueError("pitch must be an integer")
        if not -12 <= pitch <= 12:
            raise ValueError("pitch must be between -12 and 12")
        out["pitch"] = pitch
    if raw.get("vol") is not None:
        try:
            vol = float(raw["vol"])
        except (TypeError, ValueError):
            raise ValueError("vol must be a number")
        if not 0.01 <= vol <= 10.0:
            raise ValueError("vol must be between 0.01 and 10")
        out["vol"] = round(vol, 3)
    if raw.get("clone_strength") is not None:
        try:
            clone_strength = float(raw["clone_strength"])
        except (TypeError, ValueError):
            raise ValueError("clone_strength must be a number")
        if not 0.0 <= clone_strength <= 1.0:
            raise ValueError("clone_strength must be between 0 and 1")
        out["clone_strength"] = round(clone_strength, 3)
    return out


OFFICIAL_AUDIO_EFFECT_IDS = ("filter_preset_id", "environment_id", "background_noise_id")


def normalize_audio_effects(raw) -> dict:
    """Validate the ElevenLabs audio_effects spec, keeping known keys only.

    The IDs come from GET /v1/audio-effects/catalog; the upstream answers 404
    for unknown ones, so only shape and range are checked here.
    """
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise ValueError("audio_effects must be an object")
    out: dict[str, object] = {}
    for key in OFFICIAL_AUDIO_EFFECT_IDS:
        value = raw.get(key)
        if value is None:
            continue
        value = str(value).strip()
        if not value or len(value) > 64:
            raise ValueError(f"{key} must be 1-64 characters")
        out[key] = value
    for key in ("distance", "send_level"):
        if raw.get(key) is None:
            continue
        try:
            value = float(raw[key])
        except (TypeError, ValueError):
            raise ValueError(f"{key} must be a number") from None
        if not 0.0 <= value <= 1.0:
            raise ValueError(f"{key} must be between 0 and 1")
        out[key] = round(value, 3)
    if raw.get("pan") is not None:
        try:
            pan = float(raw["pan"])
        except (TypeError, ValueError):
            raise ValueError("pan must be a number") from None
        if not -1.0 <= pan <= 1.0:
            raise ValueError("pan must be between -1 and 1")
        out["pan"] = round(pan, 3)
    # send_level only has meaning next to an environment; without one the
    # upstream ignores it, so drop it to keep request bodies stable.
    if "environment_id" not in out:
        out.pop("send_level", None)
    return out


def snap_v3_stability(model: str, settings: dict | None) -> dict | None:
    """Snap `stability` to the steps eleven_v3 actually accepts.

    Every other engine takes any value in [0, 1], and clients send the whole
    range, but eleven_v3 answers 400 for anything but 0 / 0.5 / 1. A 400 here
    reads as "this voice is broken" rather than "this value is unsupported",
    so clamp to the nearest step the same way an out-of-range speed is clamped.
    """
    if model != "eleven_v3" or not settings:
        return settings
    value = settings.get("stability")
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return settings
    snapped = min(OFFICIAL_V3_STABILITY_STEPS, key=lambda step: abs(step - float(value)))
    if snapped == value:
        return settings
    return {**settings, "stability": snapped}


def _as_float(raw, default: float) -> float:
    """Read a JSON number that may arrive as a string or not at all."""
    if isinstance(raw, bool) or raw is None:
        return default
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return default
    return value if math.isfinite(value) else default


def clamp_speed(raw, provider: str = "elevenlabs") -> float:
    """Clamp a requested speed into the provider's range; never reject a number.

    OpenAI clients disagree on the limits (the official API says 0.25-4.0), so a
    value outside the upstream window is clamped rather than answered with 400.
    """
    try:
        speed = float(raw)
    except (TypeError, ValueError):
        raise ValueError("speed must be a number")
    minimum, maximum = (0.5, 2.0) if provider in ("minimax", "capcut", "fish") else (0.7, 1.2)
    return round(min(maximum, max(minimum, speed)), 3)


class SpeechResultUnknown(RuntimeError):
    """A paid request may have completed; callers must not submit it again."""

    code = "speech_result_unknown"

    def __init__(self):
        super().__init__("语音请求已发送，但暂时无法确认结果。为避免重复扣费，已停止自动重试，请先查看生成记录。")


class SubmitNotSent(RuntimeError):
    """DNS or connection refusal proves no generation request was transmitted."""


class SubmitRejected(RuntimeError):
    """The supplier explicitly rejected the request before accepting a task."""

    def __init__(self, status: int, payload: bytes):
        self.status = status
        super().__init__(f"status {status}: {trim(payload)}")


class TaskFailed(RuntimeError):
    """A terminal task failure, with explicit evidence when no credits were used."""

    def __init__(self, message: str, *, retry_safe: bool = False):
        self.retry_safe = retry_safe
        self.code = "" if retry_safe else SpeechResultUnknown.code
        super().__init__(message)


class OfficialQuotaError(RuntimeError):
    """The local official-API character budget for this month is exhausted."""


class OfficialCloneError(RuntimeError):
    """An official-clone refusal the gateway branches on by `code`."""

    def __init__(self, status: int, code: str, message: str):
        self.status = status
        self.code = code
        super().__init__(message)


class OfficialDictionaryUnknown(RuntimeError):
    """The site asked for a dictionary this adapter has no record of."""


class OfficialDictionaryKeyMissing(RuntimeError):
    """The chosen account does not hold the dictionary; another key might."""


def normalize_dictionary_ids(value: object) -> list[str]:
    """The site's dictionary ids, validated before they reach the registry."""
    if value in (None, "", []):
        return []
    if not isinstance(value, list):
        raise ValueError("pronunciation_dictionary_ids must be a list")
    if len(value) > OFFICIAL_DICTIONARY_MAX_IDS:
        raise ValueError(
            f"at most {OFFICIAL_DICTIONARY_MAX_IDS} pronunciation dictionaries per request"
        )
    ids: list[str] = []
    for item in value:
        token = str(item or "").strip()
        if not DICTIONARY_ID_RE.fullmatch(token):
            raise ValueError("invalid pronunciation dictionary id")
        if token not in ids:
            ids.append(token)
    return ids


def normalize_dictionary_rules(rules: object) -> list[dict]:
    """Validate the site's rules once, before anything reaches an account.

    Bad rules would otherwise fail on the first account and leave the others
    half-written, so a refusal here keeps the registry clean.
    """
    if not isinstance(rules, list) or not rules:
        raise ValueError("发音词典至少要有一条规则")
    if len(rules) > OFFICIAL_DICTIONARY_MAX_RULES:
        raise ValueError(f"一个发音词典最多 {OFFICIAL_DICTIONARY_MAX_RULES} 条规则")
    cleaned: list[dict] = []
    for rule in rules:
        if not isinstance(rule, dict):
            raise ValueError("发音规则的格式不对")
        word = str(rule.get("string_to_replace") or "").strip()
        if not word or len(word) > 64:
            raise ValueError("每条规则都要填「原文」，最长 64 个字符")
        kind = str(rule.get("type") or "alias").strip().lower()
        item: dict[str, object] = {"string_to_replace": word, "type": kind}
        if kind == "alias":
            alias = str(rule.get("alias") or "").strip()
            if not alias or len(alias) > 200:
                raise ValueError(f"「{word}」要填替换后的读法，最长 200 个字符")
            item["alias"] = alias
        elif kind == "phoneme":
            phoneme = str(rule.get("phoneme") or "").strip()
            alphabet = str(rule.get("alphabet") or "ipa").strip().lower()
            if not phoneme or len(phoneme) > 200:
                raise ValueError(f"「{word}」要填音标，最长 200 个字符")
            if alphabet != "ipa":
                raise ValueError("音标目前只支持 ipa")
            item["phoneme"] = phoneme
            item["alphabet"] = alphabet
        else:
            raise ValueError("规则类型只有替换读法（alias）和音标（phoneme）两种")
        for flag in ("case_sensitive", "word_boundaries"):
            if isinstance(rule.get(flag), bool):
                item[flag] = rule[flag]
        cleaned.append(item)
    return cleaned


def xml_escape(text: str) -> str:
    return (
        text.replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
        .replace("'", "&apos;")
    )


def pronunciation_lexicon(rule: dict) -> bytes:
    """The smallest PLS file that carries one rule.

    The account only offers create-from-file, so a new dictionary starts with
    the caller's first rule and add-rules then writes the whole set (it
    replaces a rule whose grapheme matches). PLS is XML, so every value is
    escaped.
    """
    word = xml_escape(str(rule.get("string_to_replace") or ""))
    if rule.get("type") == "phoneme":
        alphabet = xml_escape(str(rule.get("alphabet") or "ipa"))
        phoneme = xml_escape(str(rule.get("phoneme") or ""))
        body = f'<phoneme alphabet="{alphabet}" ph="{phoneme}"/>'
    else:
        body = f"<alias>{xml_escape(str(rule.get('alias') or ''))}</alias>"
    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<lexicon version="1.0" '
        'xmlns="http://www.w3.org/2005/01/pronunciation-lexicon" '
        'alphabet="ipa" xml:lang="en">\n'
        f"  <lexeme><grapheme>{word}</grapheme>{body}</lexeme>\n"
        "</lexicon>\n"
    ).encode()


def multipart_form(
    fields: dict[str, str],
    files: list[tuple[str, str, bytes, str]],
) -> tuple[bytes, str]:
    boundary = "----vibi" + os.urandom(16).hex()
    chunks: list[bytes] = []
    for name, value in fields.items():
        chunks.append(
            (
                f'--{boundary}\r\nContent-Disposition: form-data; '
                f'name="{name}"\r\n\r\n{value}\r\n'
            ).encode()
        )
    for name, filename, data, content_type in files:
        chunks.append(
            (
                f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"; '
                f'filename="{filename}"\r\nContent-Type: {content_type}\r\n\r\n'
            ).encode()
            + data
            + b"\r\n"
        )
    chunks.append(f"--{boundary}--\r\n".encode())
    return b"".join(chunks), f"multipart/form-data; boundary={boundary}"


def official_base_name(name: str) -> str:
    """The person's name in an account voice name: "Adam Li – Deep…" -> "Adam Li".

    Account names separate the description with a hyphen, an en dash or an em
    dash depending on who created the voice; only splitting on " - " left
    "Adam Li – Deep, Steady and Calm" unmatched and undisplayable.
    """
    text = str(name or "").strip()
    for dash in (" - ", " – ", " — "):
        if dash in text:
            text = text.split(dash, 1)[0]
    return text.strip()


def official_display_name(voice: dict) -> str:
    """The picker name for an account voice, or "" when none is curated.

    Tries every name the voice has across the pooled accounts. An account that
    renamed a voice to "James " or "Yun Elegant" still gets the curated label
    when the first word points at exactly one curated voice.
    """
    names = [str(voice.get("name") or ""), *(str(n) for n in voice.get("alt_names") or [])]
    for raw in names:
        label = OFFICIAL_VOICE_DISPLAY_NAMES.get(official_base_name(raw))
        if label:
            return label
    for raw in names:
        words = official_base_name(raw).split()
        if not words:
            continue
        hits = [
            label
            for key, label in OFFICIAL_VOICE_DISPLAY_NAMES.items()
            if key.split()[0].lower() == words[0].lower()
        ]
        if len(hits) == 1:
            return hits[0]
    return ""


class OfficialAPIError(RuntimeError):
    """A sanitized error from the optional official ElevenLabs source."""

    def __init__(
        self,
        status: int = 0,
        *,
        generation_request: bool = False,
        submit_unknown: bool = False,
        detail: str = "",
    ):
        self.status = status
        self.generation_request = generation_request
        self.submit_unknown = submit_unknown
        self.detail = detail
        if status == 429:
            message = f"{OFFICIAL_BUSY_MESSAGE}（ElevenLabs HTTP 429）"
        else:
            message = (
                f"ElevenLabs HTTP {status}"
                if status
                else "ElevenLabs request failed"
            )
            if detail:
                message += f": {detail}"
        super().__init__(message)

    @property
    def client_status(self) -> int:
        if self.submit_unknown:
            return 504
        if self.status == 429 and self.generation_request:
            return 429
        if self.generation_request and 400 <= self.status < 500:
            # Do not expose an upstream 401 as a New API token failure.
            return 400
        if self.generation_request and self.status >= 500:
            return 504
        if self.status == 400:
            return 400
        return 502


class OfficialMaintenance(OfficialAPIError):
    """No bought account is in service, so nothing official can be sent."""

    def __init__(self):
        super().__init__(503)
        self.args = (OFFICIAL_MAINTENANCE_MESSAGE,)

    def __str__(self) -> str:
        return OFFICIAL_MAINTENANCE_MESSAGE

    @property
    def client_status(self) -> int:
        return 503


class OfficialVoiceAccountResting(RuntimeError):
    """The only account that holds this voice is resting right now.

    A clone lives on one account. When that account is refused (401/402/403)
    the pool parks it for a few minutes and sends the request to the other
    account, which answers voice_not_found. Reporting that as "this voice no
    longer exists" is wrong: the voice works again as soon as the key does, so
    the user must be told to wait instead of picking another voice.
    """


class FishAPIError(RuntimeError):
    """A sanitized error from the Fish Audio upstream used by 语音-官方."""

    def __init__(self, status: int = 0, detail: str = ""):
        self.status = status
        self.detail = detail
        if status == 429:
            message = "语音上游正在限流（免费档并发已满），过十几秒再试就行。"
        elif status in (401, 403):
            message = "语音上游账号认证失败，不是你的站内令牌有误，请联系站长处理。"
        elif status == 404:
            message = "所选音色在语音上游找不到，请刷新音色列表后重新选择。"
        elif status == 422:
            message = "语音参数无效，请缩短参考文本或调整生成参数后重试。"
        elif status:
            message = f"语音上游暂时失败（HTTP {status}），请稍后重试。"
        else:
            message = "语音上游暂时连不上，请稍后重试。"
        super().__init__(message)

    @property
    def client_status(self) -> int:
        if self.status == 429:
            return 429
        if self.status in (400, 404, 422):
            return 400
        return 502


class FishVoiceUnavailable(FishAPIError):
    """The official route has no Fish reference for the selected voice."""

    def __init__(self):
        super().__init__(503)
        self.args = ("这个音色目前不在可用音色库中。请刷新音色列表并重新选择；自己的克隆请先在音色工坊确认状态。",)

    @property
    def client_status(self) -> int:
        return 503


def is_voice_not_found_detail(detail: str) -> bool:
    """Does an upstream detail mean "this account does not hold the voice"?"""
    text = str(detail or "").strip()
    if text.rstrip(".").casefold() in (
        "voice_not_found",
        "voice not found",
        "voice was not found",
        "the voice was not found",
        "the selected voice was not found",
    ):
        return True
    # ElevenLabs words this as `A voice with ID 'x' was not found.`; older
    # responses said voice_id and skipped the quotes, so accept both.
    return bool(
        re.fullmatch(
            r"a voice (?:with|for) (?:the )?(?:voice_id|id) ['\"]?[A-Za-z0-9_-]+['\"]? was not found\.?",
            text,
            re.IGNORECASE,
        )
    )


def is_voice_access_denied_detail(detail: str) -> bool:
    """Does an upstream refusal mean this voice must be verified first?

    ElevenLabs answers a clone it has flagged with a 401 whose detail reads
    "This voice requires verification. Please verify your voice to continue."
    (code voice_access_denied, status detected_captcha_voice). The account and
    every other voice on it are fine, so this must neither rest the key nor be
    reported as an account-auth failure.
    """
    text = str(detail or "").casefold()
    return any(
        marker in text
        for marker in (
            "voice_access_denied",
            "detected_captcha_voice",
            "requires verification",
            "verify your voice",
        )
    )


def official_error_detail(exc: urllib.error.HTTPError) -> str:
    """Extract the provider's validation hint without echoing secret data."""
    try:
        payload = json.loads(exc.read(2048))
    except (ValueError, OSError, UnicodeDecodeError):
        return ""
    details = payload.get("detail") if isinstance(payload, dict) else None
    if isinstance(details, list) and details and isinstance(details[0], dict):
        return str(details[0].get("msg") or "")[:200]
    if isinstance(details, str):
        return details[:200]
    if isinstance(details, dict):
        # Validation failures come back as an object, e.g.
        # {"status": "audio_too_short"} — that hint is the useful part.
        return str(details.get("message") or details.get("status") or "")[:200]
    return ""


def fish_error_detail(exc: urllib.error.HTTPError, secret: str = "") -> str:
    """Extract a bounded validation hint without echoing credentials."""
    try:
        payload = json.loads(exc.read(4096))
    except (ValueError, OSError, UnicodeDecodeError):
        return ""
    if isinstance(payload, list):
        details = payload
    elif isinstance(payload, dict):
        details = payload.get("detail")
    else:
        details = None
    if isinstance(details, list):
        hints = []
        for item in details[:3]:
            if not isinstance(item, dict):
                continue
            field = ".".join(
                str(part) for part in item.get("loc") or [] if str(part) != "body"
            )
            message = str(item.get("msg") or item.get("message") or "")
            hints.append(f"{field}: {message}" if field and message else message or field)
        detail = "; ".join(hints)
    elif isinstance(details, dict):
        detail = str(details.get("message") or details.get("status") or "")
    else:
        detail = str(details or payload.get("message") or "") if isinstance(payload, dict) else ""
    detail = " ".join(detail.split())[:500]
    return detail.replace(secret, "[redacted]") if secret else detail


def env(name: str, default: str = "") -> str:
    return (os.environ.get(name) or default).strip()


def secret_env(name: str) -> str:
    """Read a secret from an environment value or an explicitly named file."""
    value = env(name)
    if value:
        return value
    secret_path = env(f"{name}_FILE")
    if not secret_path:
        return ""
    try:
        return Path(secret_path).read_text(encoding="utf-8").strip()
    except OSError:
        raise SystemExit(f"{name}_FILE could not be read") from None


def secret_env_list(name: str) -> list[str]:
    """Read a pool of secrets, preserving order and dropping duplicates.

    Accepts `NAME` (comma or space separated) and/or `NAME_FILE`, one key per
    line. Blank lines and `#` comments are ignored so a hand-written pool file
    stays readable.
    """
    values: list[str] = []
    raw = env(name)
    if raw:
        values.extend(item for item in raw.replace(",", " ").split() if item)
    path = env(f"{name}_FILE")
    if path:
        try:
            text = Path(path).read_text(encoding="utf-8")
        except OSError:
            raise SystemExit(f"{name}_FILE could not be read") from None
        for line in text.splitlines():
            line = line.strip()
            if line and not line.startswith("#"):
                values.append(line)
    ordered: list[str] = []
    for value in values:
        if value not in ordered:
            ordered.append(value)
    return ordered


def env_int(name: str, default: int) -> int:
    raw = env(name)
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError:
        LOG.warning("ignoring invalid %s=%r", name, raw)
        return default
    return value if value >= 1 else default


def env_seconds(name: str, default: float) -> float:
    raw = env(name)
    if not raw:
        return default
    units = {"ms": 0.001, "s": 1.0, "m": 60.0, "h": 3600.0}
    for suffix, factor in units.items():
        if raw.endswith(suffix):
            try:
                return max(float(raw[: -len(suffix)]) * factor, 0.001)
            except ValueError:
                break
    try:
        return max(float(raw), 0.001)
    except ValueError:
        LOG.warning("ignoring invalid %s=%r", name, raw)
        return default


class Upstream:
    def __init__(self, base_url: str, api_key: str):
        self.base_url = base_url.rstrip("/")
        self.api_key = api_key

    @property
    def configured(self) -> bool:
        return bool(self.base_url and self.api_key)


class FishAccount:
    """One Fish Audio account. A clone belongs to the account that made it."""

    def __init__(self, base_url: str, api_key: str, model: str = "", latency: str = ""):
        self.base_url = base_url.rstrip("/")
        self.api_key = api_key
        self.model = model
        self.latency = latency
        # Stable label for the clone map; never store the key itself there.
        self.account_id = "f" + hashlib.sha256(api_key.encode("utf-8")).hexdigest()[:8]



def official_expiry_unix(raw) -> int | None:
    """An account's expiry: unix seconds, or a YYYY-MM-DD date in China time.

    A date means the start of that day, so a plan that "ends on the 27th" is
    treated as gone on the 27th rather than a day later.
    """
    if raw is None or raw == "":
        return None
    if isinstance(raw, bool):
        raise ValueError("invalid expires")
    if isinstance(raw, (int, float)) and raw > 0:
        return int(raw)
    text = str(raw).strip()
    if text.isdigit():
        return int(text)
    match = re.fullmatch(r"(\d{4})-(\d{2})-(\d{2})", text)
    if not match:
        raise ValueError("expires must be unix seconds or YYYY-MM-DD")
    try:
        day = time.strptime(text, "%Y-%m-%d")
    except ValueError:
        raise ValueError("expires must be unix seconds or YYYY-MM-DD") from None
    return calendar.timegm(day) - 8 * 3600


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """Prevent authenticated official requests from forwarding keys on redirect."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class Config:
    def __init__(self, listen: str):
        self.listen = listen
        self.primary = Upstream(
            env("VIBI_BASE_URL", "https://api.vibi.pro"), env("VIBI_API_KEY")
        )
        self.genvoice = Upstream("https://api.genvoice.pro", secret_env("GENVOICE_API_KEY"))
        self.genvoice_cache_id = hashlib.sha256(self.genvoice.api_key.encode()).hexdigest()
        self.fallback = Upstream(
            env("VIBI_FALLBACK_BASE_URL"), env("VIBI_FALLBACK_API_KEY")
        )
        self.official_keys = tuple(secret_env_list("ELEVENLABS_API_KEYS"))
        single_key = secret_env("ELEVENLABS_API_KEY")
        if single_key and single_key not in self.official_keys:
            self.official_keys = (single_key, *self.official_keys)
        # Every key ever handed to the adapter; `official_keys` is narrowed
        # to the ones in service once the account registry is applied.
        self.official_keys_configured = self.official_keys
        self.official_keys_file = env("ELEVENLABS_API_KEYS_FILE")
        self.voice_package_internal_token = env("VOICE_PACKAGE_INTERNAL_TOKEN").strip()
        self.official_account_sweep = env_seconds("OFFICIAL_ACCOUNT_SWEEP_INTERVAL", 3600)
        self.official = Upstream(
            OFFICIAL_ELEVENLABS_BASE_URL,
            self.official_keys[0] if self.official_keys else "",
        )
        direct_voice_ids = [
            item.strip()
            for item in env("ELEVENLABS_DIRECT_VOICE_IDS").split(",")
            if item.strip()
        ]
        if any(
            not VOICE_ID_RE.fullmatch(item)
            or CLONE_ID_RE.fullmatch(item)
            or SYSTEM_VOICE_RE.fullmatch(item)
            for item in direct_voice_ids
        ):
            raise SystemExit("ELEVENLABS_DIRECT_VOICE_IDS contains an invalid voice ID")
        self.official_voice_ids = frozenset(direct_voice_ids)
        if self.official_voice_ids and not self.official.api_key:
            raise SystemExit(
                "ELEVENLABS_API_KEY or ELEVENLABS_API_KEY_FILE is required "
                "when ELEVENLABS_DIRECT_VOICE_IDS is configured"
            )
        self.official_cache_revision = env("ELEVENLABS_CACHE_REVISION", "1")
        # Stowed official clones are deleted upstream to free a slot; the
        # sample kept here is the only way to rebuild them later.
        self.official_clone_dir = Path(
            env("OFFICIAL_CLONE_DIR", "/opt/vibi-tts/official-clones")
        )
        # Route an allowlisted voice to the official API only when the text
        # actually contains audio tags; untagged text stays on Vibi so plain
        # speech keeps the cheaper cost and the existing voice behaviour.
        self.official_tag_routing = env("ELEVENLABS_TAG_ROUTING", "0").strip().lower() in (
            "1",
            "true",
            "yes",
            "on",
        )
        # Route every official voice to the official engine, including plain
        # text (better consistency; the account's credits are cheap).
        self.official_always_direct = env(
            "ELEVENLABS_OFFICIAL_ALWAYS", "0"
        ).strip().lower() in ("1", "true", "yes", "on")
        try:
            self.official_monthly_char_budget = max(
                0, int(env("ELEVENLABS_MONTHLY_CHAR_BUDGET", "0").strip() or "0")
            )
        except ValueError:
            raise SystemExit(
                "ELEVENLABS_MONTHLY_CHAR_BUDGET must be a non-negative integer"
            )
        self.official_usage_file = env("ELEVENLABS_USAGE_FILE").strip()
        # The speaker model needs numpy and onnxruntime, which live in their
        # own venv; unset leaves rebuilds unchecked, exactly as before.
        self.voiceprint_cmd = tuple(shlex.split(env("VOICEPRINT_CMD")))
        if self.official_monthly_char_budget and not self.official_usage_file:
            raise SystemExit(
                "ELEVENLABS_USAGE_FILE is required when "
                "ELEVENLABS_MONTHLY_CHAR_BUDGET is set"
            )
        try:
            self.official_credits_per_char = max(
                0.01,
                float(env("ELEVENLABS_CREDITS_PER_CHAR", "").strip()
                      or DEFAULT_OFFICIAL_CREDITS_PER_CHAR),
            )
        except ValueError:
            raise SystemExit("ELEVENLABS_CREDITS_PER_CHAR must be a number")
        try:
            self.official_credit_reserve = max(
                0, int(env("ELEVENLABS_CREDIT_RESERVE", "").strip()
                       or DEFAULT_OFFICIAL_CREDIT_RESERVE)
            )
        except ValueError:
            raise SystemExit("ELEVENLABS_CREDIT_RESERVE must be a non-negative integer")
        self.official_allow_unverified_quota = env(
            "ELEVENLABS_ALLOW_UNVERIFIED_QUOTA", "0"
        ).strip().lower() in ("1", "true", "yes", "on")
        self.official_key_fingerprint = (
            hashlib.sha256("\x00".join(self.official_keys).encode()).hexdigest()
            if self.official_keys
            else ""
        )
        self.voice = env("VIBI_VOICE_ID")
        self.voice_map = dict(VOICE_PRESETS)
        map_path = env("VIBI_VOICE_MAP_FILE")
        if map_path:
            try:
                extra = json.loads(Path(map_path).read_text(encoding="utf-8"))
            except (OSError, ValueError) as exc:
                LOG.warning("ignoring voice map %s: %s", map_path, exc)
            else:
                for alias, entry in extra.items():
                    if isinstance(entry, str):
                        entry = {"id": entry, "name": alias, "gender": ""}
                    if isinstance(entry, dict) and entry.get("id"):
                        self.voice_map[str(alias).lower()] = entry
                LOG.info("loaded %d extra voice aliases from %s", len(extra), map_path)
        self.language = env("VIBI_LANGUAGE_CODE", "zh")
        self.minimax_model = env("VIBI_MINIMAX_MODEL", MINIMAX_MODEL)
        self.cache_dir = Path(env("VIBI_CACHE_DIR", "cache"))
        self.cache_ttl = env_seconds("VIBI_CACHE_TTL", 168 * 3600)
        # 语音-官方 speaks on Fish Audio while the ElevenLabs pool is empty.
        # Several free accounts share the work: FISH_API_KEYS keeps the pool,
        # FISH_API_KEY remains the single-account fallback.
        fish_base = env("FISH_BASE_URL", "https://api.fish.audio")
        fish_keys = list(secret_env_list("FISH_API_KEYS"))
        if not fish_keys:
            legacy_fish_key = secret_env("FISH_API_KEY")
            if legacy_fish_key:
                fish_keys = [legacy_fish_key]
        self.fish_model = env("FISH_MODEL", "s3-pro-free")
        self.fish_latency = env(
            "FISH_LATENCY", "low" if self.fish_model == "s3-pro" else ""
        ).strip().lower()
        paid_file = env("FISH_SPEECH_PAID_KEYS_FILE")
        paid_model = env("FISH_SPEECH_MODEL", "s3-pro").strip()
        paid_latency = env("FISH_SPEECH_LATENCY", "low").strip().lower()
        paid_keys = []
        if paid_file:
            try:
                paid_keys = [
                    line.strip()
                    for line in Path(paid_file).read_text(encoding="utf-8").splitlines()
                    if line.strip() and not line.strip().startswith("#")
                ]
            except OSError as exc:
                LOG.warning("ignoring Fish paid speech keys %s: %s", paid_file, exc)
        speech_keys = paid_keys + [key for key in fish_keys if key not in paid_keys]
        self.fish_accounts = tuple(
            FishAccount(
                fish_base,
                key,
                paid_model if key in paid_keys else self.fish_model,
                paid_latency if key in paid_keys else self.fish_latency,
            )
            for key in speech_keys
        )
        self.fish_ready = bool(fish_base and self.fish_accounts)
        design_keys = secret_env_list("FISH_VOICE_DESIGN_API_KEYS")
        if not design_keys:
            default_design_keys = Path(__file__).with_name("fish.paid.keys")
            try:
                design_keys = [
                    line.strip()
                    for line in default_design_keys.read_text(encoding="utf-8").splitlines()
                    if line.strip() and not line.strip().startswith("#")
                ]
            except OSError:
                design_keys = []
        self.fish_design_accounts = tuple(
            FishAccount(fish_base, key, self.fish_model, self.fish_latency)
            for key in design_keys
        ) or self.fish_accounts
        self.fish_usage_file = Path(
            env("FISH_USAGE_FILE", str(self.cache_dir / "fish-usage.json"))
        )
        self.fish_account_concurrency = env_int("FISH_ACCOUNT_CONCURRENCY", 5)
        self.fish_clone_file = Path(
            env("FISH_CLONES_FILE", str(self.cache_dir / "fish-clones.json"))
        )
        self.paused_features = frozenset(
            name
            for name in re.split(r"[\s,]+", env("OFFICIAL_PAUSED_FEATURES"))
            if name in OFFICIAL_PAUSABLE_FEATURES
        )
        self.max_in_flight = env_int("VIBI_MAX_IN_FLIGHT", 4)
        self.queue_wait = env_seconds("VIBI_QUEUE_TIMEOUT", 10)
        self.poll_interval = env_seconds("VIBI_POLL_INTERVAL", 0.4)
        self.poll_timeout = env_seconds("VIBI_POLL_TIMEOUT", 120)
        self.request_timeout = env_seconds("VIBI_REQUEST_TIMEOUT", 20)
        # Bound recovery attempts; a paid resubmit additionally requires an
        # explicit rejection or terminal zero-charge evidence.
        self.task_retries = min(env_int("VIBI_TASK_RETRIES", 1), 5)
        self.task_retry_delay = env_seconds("VIBI_TASK_RETRY_DELAY", 1)
        self.proxy = env("VIBI_PROXY_URL") or env("HTTPS_PROXY")
        if self.fallback.base_url and not self.fallback.api_key:
            raise SystemExit("VIBI_FALLBACK_BASE_URL requires VIBI_FALLBACK_API_KEY")

    def resolve_voice(self, raw: str) -> str:
        name = (raw or "").strip()
        if not name:
            return self.voice
        if name in self.official_voice_ids:
            return name
        # A client written against the official docs sends the published name
        # ("Rachel"), which is neither an id nor one of our display names.
        alias = OFFICIAL_VOICE_ALIAS_LOWER.get(name.lower())
        if alias:
            return alias
        # A documented voice this account genuinely cannot speak: say so, and do
        # not silently hand back a different person's voice.
        if name.capitalize() in OFFICIAL_VOICE_UNAVAILABLE:
            raise SpeechInputError(
                f"官方音色「{name}」在当前账号不可用"
                "（ElevenLabs 文档里的这个 id 在本账号返回 voice_not_found）。"
                "请换用 Sarah、Adam、Bella、Laura、Jessica、George 等官方音色。"
            )
        entry = self.voice_map.get(name.lower())
        if entry:
            return str(entry["id"])
        if VOICE_ID_RE.match(name):
            return name
        # Never substitute another voice silently: a client that sent a display
        # name (or a removed voice) would otherwise be billed for audio in a
        # different voice without noticing.
        raise SpeechInputError(
            f"unknown voice {name!r}"
            "（音色不存在；请调用 GET /v1/voices 获取可用音色 id，"
            "不要传显示名）"
        )

    def voice_catalog(self) -> list[dict]:
        aliases: dict[str, list[str]] = {}
        for alias, entry in self.voice_map.items():
            aliases.setdefault(str(entry["id"]), []).append(alias)
        out = []
        for voice_id, names in aliases.items():
            entry = self.voice_map[names[0]]
            out.append(
                {
                    "voice_id": voice_id,
                    "name": entry.get("name") or names[0],
                    "labels": {"gender": entry.get("gender", ""), "language": "zh"},
                    "aliases": sorted(names),
                }
            )
        out.sort(key=lambda item: item["aliases"][0])
        return out


class Client:
    def __init__(self, cfg: Config):
        handlers = []
        if cfg.proxy:
            handlers.append(
                urllib.request.ProxyHandler({"http": cfg.proxy, "https": cfg.proxy})
            )
            LOG.info("routing upstream through proxy %s", redact(cfg.proxy))
        self.opener = urllib.request.build_opener(*handlers)
        self.official_opener = urllib.request.build_opener(*handlers, NoRedirect())
        self.cfg = cfg
        self.official_read_lock = threading.Lock()
        self.official_read_failures = 0
        self.official_read_open_until = 0.0
        self.official_keys = tuple(getattr(cfg, "official_keys", ()) or ())
        self.official_key_lock = threading.Lock()
        self.official_key_cursor = 0
        self.official_blocked: dict[str, float] = {}
        # Key ids the public pool must not lean on: spare and team-bound
        # accounts (reserved) and accounts about to lapse (draining). They
        # still answer for the voices they hold; the server sets both from
        # the account registry.
        self.official_reserved: frozenset[str] = frozenset()
        self.official_draining: frozenset[str] = frozenset()
        # Set when the provider refuses a key, so the account watch probes
        # it now instead of at the next hourly sweep.
        self.official_refused = threading.Event()
        # Which pooled account served a voice last time. Clones and Voice
        # Design creations exist on one account only, so a plain round-robin
        # would hit 404 on the other one every other request.
        self.official_voice_key_lock = threading.Lock()
        self.official_voice_keys: dict[str, str] = {}
        # Which accounts the pool listing places each voice on, by key id. A
        # voice cloned to both accounts can then follow the balance instead of
        # the account that happened to speak it first. A missing id means "not
        # learned yet": only the upstream can say where an unlisted voice lives.
        self.official_voice_holders_lock = threading.Lock()
        self.official_voice_holders: dict[str, frozenset[str]] = {}
        # Voices the upstream refused as "requires verification". Only a real
        # synthesis reveals this (listing and per-voice reads still answer
        # 200), so the site shows the state it learned from failed attempts
        # instead of making support guess.
        self.official_voice_flag_lock = threading.Lock()
        self.official_voice_flags: dict[str, float] = self._load_voice_flags()
        # A voice the site knows by one id can exist on several accounts under
        # different ids: a copy re-created from its samples is a new voice
        # upstream. The site id stays the key callers use, and this maps it to
        # the id each account answers to, so a request naming the site id
        # speaks on whichever account the balance picked.
        self.official_mirrors_lock = threading.Lock()
        self.official_mirrors: dict[str, dict[str, str]] = {}
        # Site pronunciation dictionaries, mapped to the upstream object that
        # exists on each pooled account. Loaded on first use so a restart does
        # not need the account to answer before the first synthesis.
        self.official_dictionary_lock = threading.Lock()
        self.official_dictionaries: dict[str, dict] | None = None
        # Voice slots per account, so the shared library knows where a new
        # voice fits without asking the account on every page view.
        self.official_slots_lock = threading.Lock()
        self.official_slots_cache: dict[str, tuple[float, int, int]] = {}

    def _voice_flag_path(self) -> Path:
        return self.cfg.cache_dir / OFFICIAL_VOICE_FLAG_FILE

    def _load_voice_flags(self) -> dict[str, float]:
        try:
            raw = json.loads(self._voice_flag_path().read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
        if not isinstance(raw, dict):
            return {}
        return {
            str(voice_id): float(at)
            for voice_id, at in raw.items()
            if isinstance(voice_id, str) and isinstance(at, (int, float))
        }

    def mark_voice_verification(self, voice_id: str) -> None:
        """Remember that the upstream wants this voice verified.

        The upstream reports this when creating a voice or refusing synthesis.
        A later successful synthesis clears the flag.
        """
        if not voice_id:
            return
        with self.official_voice_flag_lock:
            self.official_voice_flags[voice_id] = time.time()
            snapshot = dict(self.official_voice_flags)
        self._store_voice_flags(snapshot)

    def clear_voice_verification(self, voice_id: str) -> None:
        with self.official_voice_flag_lock:
            if self.official_voice_flags.pop(voice_id, None) is None:
                return
            snapshot = dict(self.official_voice_flags)
        self._store_voice_flags(snapshot)

    def voice_verification_flags(self) -> dict[str, float]:
        with self.official_voice_flag_lock:
            return dict(self.official_voice_flags)

    def _store_voice_flags(self, snapshot: dict[str, float]) -> None:
        path = self._voice_flag_path()
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            tmp = path.with_suffix(".tmp")
            tmp.write_text(
                json.dumps(snapshot, separators=(",", ":")), encoding="utf-8"
            )
            tmp.replace(path)
        except OSError as exc:
            LOG.warning("official voice flag write failed: %s", exc)

    def official_voice_key(self, voice_id: str) -> str | None:
        with self.official_voice_key_lock:
            return self.official_voice_keys.get(voice_id)

    def official_voice_account_resting(self, voice_id: str) -> bool:
        """Is the account known to hold this voice parked right now?

        Only the affinity key can answer this: the other accounts answer
        voice_not_found for a voice they do not hold, which looks exactly like
        a deleted voice. A voice with no recorded affinity may live anywhere,
        so it is not called resting.
        """
        key = self.official_voice_key(voice_id)
        if not key:
            return False
        return key not in self.official_keys_available()

    def remember_official_voice_key(self, voice_id: str, key: str) -> None:
        if not voice_id or not key:
            return
        with self.official_voice_key_lock:
            if len(self.official_voice_keys) >= 2000:
                self.official_voice_keys.pop(next(iter(self.official_voice_keys)))
            self.official_voice_keys[voice_id] = key

    def official_voice_holders_of(self, voice_id: str) -> frozenset[str] | None:
        """Accounts known to hold this voice, or None when nothing is known."""
        with self.official_voice_holders_lock:
            return self.official_voice_holders.get(voice_id)

    def remember_official_voice_holder(self, voice_id: str, key: str) -> None:
        """Record an account we know holds the voice, we just put it there."""
        if not voice_id or not key:
            return
        self.remember_official_voice_holder_id(voice_id, self.official_key_id(key))

    def remember_official_voice_holder_id(self, voice_id: str, key_id: str) -> None:
        """Same, for callers that already hold the key id (mirrors, listings)."""
        if not voice_id or not key_id:
            return
        with self.official_voice_holders_lock:
            known = self.official_voice_holders.get(voice_id, frozenset())
            self.official_voice_holders[voice_id] = known | {key_id}

    def forget_official_voice_holder(self, voice_id: str) -> None:
        with self.official_voice_holders_lock:
            self.official_voice_holders.pop(voice_id, None)

    def forget_official_voice_holder_id(self, voice_id: str, key_id: str) -> None:
        """Drop one account from a voice's holder set (a copy was removed)."""
        with self.official_voice_holders_lock:
            known = self.official_voice_holders.get(voice_id)
            if not known or key_id not in known:
                return
            left = known - {key_id}
            if left:
                self.official_voice_holders[voice_id] = frozenset(left)
            else:
                self.official_voice_holders.pop(voice_id, None)

    def official_voice_holder_snapshot(self) -> dict[str, list[str]]:
        with self.official_voice_holders_lock:
            return {
                voice_id: sorted(held)
                for voice_id, held in self.official_voice_holders.items()
            }

    def restore_official_voice_holders(self, raw: object) -> None:
        if not isinstance(raw, dict):
            return
        restored = {
            str(voice_id): frozenset(str(key_id) for key_id in held)
            for voice_id, held in raw.items()
            if isinstance(held, list) and held
        }
        with self.official_voice_holders_lock:
            self.official_voice_holders = restored

    def official_voice_for(self, key: str, voice_id: str) -> str:
        """The id this account answers to for a site voice id."""
        with self.official_mirrors_lock:
            mirrors = self.official_mirrors.get(voice_id)
            if not mirrors:
                return voice_id
            return mirrors.get(self.official_key_id(key), voice_id)

    def official_mirror_ids(self) -> frozenset[str]:
        """Copy ids, which are aliases of a site voice and never listed."""
        with self.official_mirrors_lock:
            return frozenset(
                mirror_id
                for mirrors in self.official_mirrors.values()
                for mirror_id in mirrors.values()
            )

    def remember_official_mirror(
        self, voice_id: str, key: str, mirror_id: str
    ) -> None:
        if not voice_id or not key or not mirror_id:
            return
        key_id = self.official_key_id(key)
        with self.official_mirrors_lock:
            mirrors = dict(self.official_mirrors.get(voice_id, {}))
            mirrors[key_id] = mirror_id
            self.official_mirrors[voice_id] = mirrors
        self.remember_official_voice_holder_id(voice_id, key_id)

    def forget_official_mirror(self, voice_id: str, key_id: str | None = None) -> None:
        """Drop one copy, or every copy of a voice that no longer exists."""
        with self.official_mirrors_lock:
            if key_id is None:
                self.official_mirrors.pop(voice_id, None)
                return
            mirrors = dict(self.official_mirrors.get(voice_id, {}))
            mirrors.pop(key_id, None)
            if mirrors:
                self.official_mirrors[voice_id] = mirrors
            else:
                self.official_mirrors.pop(voice_id, None)

    def official_mirror_snapshot(self) -> dict[str, dict[str, str]]:
        with self.official_mirrors_lock:
            return {
                voice_id: dict(mirrors)
                for voice_id, mirrors in self.official_mirrors.items()
            }

    def restore_official_mirrors(self, raw: object) -> None:
        if not isinstance(raw, dict):
            return
        restored = {
            str(voice_id): {
                str(key_id): str(mirror_id)
                for key_id, mirror_id in mirrors.items()
                if isinstance(mirror_id, str) and mirror_id
            }
            for voice_id, mirrors in raw.items()
            if isinstance(mirrors, dict) and mirrors
        }
        with self.official_mirrors_lock:
            self.official_mirrors = restored

    @staticmethod
    def official_key_id(key: str) -> str:
        """A stable, non-reversible name for a key, safe to log and cache."""
        return hashlib.sha256(key.encode()).hexdigest()[:16]

    def official_key_available(self, key: str) -> bool:
        """May this exact account serve a request right now?"""
        now = time.time()
        with self.official_key_lock:
            for key_id, until in list(self.official_blocked.items()):
                if until <= now:
                    self.official_blocked.pop(key_id, None)
            return self.official_key_id(key) not in self.official_blocked

    def official_keys_available(self) -> list[str]:
        return [key for key in self.official_keys if self.official_key_available(key)]

    def pick_official_key(
        self,
        prefer: str | None = None,
        skip: frozenset[str] = frozenset(),
        only: bool = False,
        order: tuple[str, ...] = (),
    ) -> str:
        """Next key in the pool: `prefer`, then `order`, else round-robin.

        `order` is a caller's ranking, richest balance first, and is walked
        before the blind round-robin so the pool follows the credit left on
        each account. Keys outside it stay reachable as the last resort,
        because a voice the listing missed still speaks on the account that
        holds it.
        """
        available = [key for key in self.official_keys_available() if key not in skip]
        # `only` means the caller cannot be served by any other account, so an
        # exhausted pool raises instead of handing back a different key.
        if only and prefer:
            return prefer
        if prefer and prefer in available:
            return prefer
        for key in order:
            if key in available:
                return key
        if not available:
            if not self.official_keys:
                raise OfficialMaintenance()
            raise OfficialAPIError(503)
        # The blind round-robin spreads public traffic over the public pool;
        # the other accounts stay reachable when nothing else is left.
        avoided = self.official_reserved | self.official_draining
        preferred = [key for key in available if self.official_key_id(key) not in avoided]
        with self.official_key_lock:
            pool = preferred or available
            chosen = pool[self.official_key_cursor % len(pool)]
            self.official_key_cursor += 1
        return chosen

    def block_official_key(
        self, key: str, seconds: float = OFFICIAL_KEY_BLOCK_TTL
    ) -> None:
        with self.official_key_lock:
            self.official_blocked[self.official_key_id(key)] = time.time() + seconds
        self.official_refused.set()

    # ---- pronunciation dictionaries -------------------------------------
    def _official_dictionary_path(self) -> Path:
        return self.cfg.cache_dir / OFFICIAL_DICTIONARY_INDEX_FILE

    def _load_official_dictionaries(self) -> dict[str, dict]:
        try:
            raw = json.loads(self._official_dictionary_path().read_text("utf-8"))
        except (OSError, ValueError):
            return {}
        entries = raw.get("dictionaries") if isinstance(raw, dict) else None
        if not isinstance(entries, dict):
            return {}
        return {
            str(dict_id): entry
            for dict_id, entry in entries.items()
            if isinstance(entry, dict) and isinstance(entry.get("upstream"), dict)
        }

    def _store_official_dictionaries(self, entries: dict[str, dict]) -> None:
        path = self._official_dictionary_path()
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            tmp = path.with_suffix(".tmp")
            tmp.write_text(
                json.dumps({"dictionaries": entries}, separators=(",", ":")),
                "utf-8",
            )
            tmp.replace(path)
        except OSError as exc:
            LOG.warning("official dictionary index write failed: %s", exc)

    def _dictionary_entries_locked(self) -> dict[str, dict]:
        """The registry; callers must hold official_dictionary_lock."""
        if self.official_dictionaries is None:
            self.official_dictionaries = self._load_official_dictionaries()
        return self.official_dictionaries

    def _official_key_by_id(self, key_id: str) -> str | None:
        for key in self.cfg.official_keys:
            if self.official_key_id(key) == key_id:
                return key
        return None

    def _dictionary_archive_upstream(self, key: str, upstream_id: str) -> None:
        """Best effort: leave no half-created dictionary on a pooled account."""
        if not upstream_id:
            return
        try:
            self._official_json(
                "PATCH",
                f"/v1/pronunciation-dictionaries/{urllib.parse.quote(upstream_id, safe='')}",
                {"archived": True},
                key=key,
                key_only=True,
                timeout=OFFICIAL_DICTIONARY_TIMEOUT,
            )
        except (OfficialAPIError, RuntimeError) as exc:
            LOG.warning(
                "official dictionary cleanup on %s failed: %s",
                self.official_key_id(key)[:8],
                exc,
            )

    def _official_dictionary_create_on_key(
        self, key: str, dictionary_id: str, name: str, rules: list[dict]
    ) -> dict:
        body, content_type = multipart_form(
            {"name": name, "description": f"site:{dictionary_id}"},
            [
                (
                    "file",
                    "lexicon.pls",
                    pronunciation_lexicon(rules[0]),
                    "application/pls+xml",
                )
            ],
        )
        created = self._official_json(
            "POST",
            "/v1/pronunciation-dictionaries/add-from-file",
            form=(body, content_type),
            key=key,
            key_only=True,
            timeout=OFFICIAL_DICTIONARY_TIMEOUT,
        )
        upstream_id = str(created.get("id") or "") if isinstance(created, dict) else ""
        if not upstream_id:
            raise OfficialAPIError(502, detail="dictionary create response lacks an id")
        version_id = str(created.get("version_id") or "")
        try:
            updated = self._official_json(
                "POST",
                f"/v1/pronunciation-dictionaries/{urllib.parse.quote(upstream_id, safe='')}/add-rules",
                {"rules": rules},
                key=key,
                key_only=True,
                timeout=OFFICIAL_DICTIONARY_TIMEOUT,
            )
        except OfficialAPIError:
            self._dictionary_archive_upstream(key, upstream_id)
            raise
        if isinstance(updated, dict):
            version_id = str(updated.get("version_id") or version_id)
        return {"id": upstream_id, "version_id": version_id, "rules_num": len(rules)}

    def official_dictionary_create(
        self, dictionary_id: str, name: str, rules: object
    ) -> dict:
        """Create the dictionary on every pooled account.

        One account cannot serve a voice that lives on the other, and the
        account that renders a request is chosen per call by the pool. Creating
        on all of them keeps every voice usable with every dictionary.
        """
        if not self.official_keys:
            raise OfficialAPIError(503)
        cleaned = normalize_dictionary_rules(rules)
        clean_name = (str(name or "").strip() or "发音词典")[:OFFICIAL_DICTIONARY_NAME_MAX]
        created: dict[str, dict] = {}
        for key in self.cfg.official_keys:
            try:
                created[self.official_key_id(key)] = self._official_dictionary_create_on_key(
                    key, dictionary_id, clean_name, cleaned
                )
            except (OfficialAPIError, RuntimeError):
                for key_id, record in created.items():
                    previous = self._official_key_by_id(key_id)
                    if previous:
                        self._dictionary_archive_upstream(
                            previous, str(record.get("id") or "")
                        )
                raise
        entry = {
            "name": clean_name,
            "rules_num": len(cleaned),
            "updated_at": time.time(),
            "upstream": created,
        }
        with self.official_dictionary_lock:
            entries = self._dictionary_entries_locked()
            entries[dictionary_id] = entry
            self._store_official_dictionaries(entries)
        return {
            "dictionary_id": dictionary_id,
            "name": clean_name,
            "rules_num": len(cleaned),
            "accounts": len(created),
        }

    def official_dictionary_update(
        self, dictionary_id: str, name: str | None, rules: object
    ) -> dict:
        cleaned = normalize_dictionary_rules(rules)
        with self.official_dictionary_lock:
            entries = self._dictionary_entries_locked()
            entry = entries.get(dictionary_id)
            if entry is None:
                raise OfficialDictionaryUnknown(dictionary_id)
            upstream = dict(entry.get("upstream") or {})
            previous_name = str(entry.get("name") or "")
        clean_name = (str(name or "").strip() or previous_name or "发音词典")[
            :OFFICIAL_DICTIONARY_NAME_MAX
        ]
        renamed = clean_name != previous_name
        updated: dict[str, dict] = {}
        for key_id, record in upstream.items():
            upstream_id = str(record.get("id") or "")
            key = self._official_key_by_id(key_id)
            if key is None or not upstream_id:
                # The account left the pool; keep what we know for a restore.
                updated[key_id] = record
                continue
            version_id = str(record.get("version_id") or "")
            result = self._official_json(
                "POST",
                f"/v1/pronunciation-dictionaries/{urllib.parse.quote(upstream_id, safe='')}/add-rules",
                {"rules": cleaned},
                key=key,
                key_only=True,
                timeout=OFFICIAL_DICTIONARY_TIMEOUT,
            )
            if isinstance(result, dict):
                version_id = str(result.get("version_id") or version_id)
            if renamed:
                self._official_json(
                    "PATCH",
                    f"/v1/pronunciation-dictionaries/{urllib.parse.quote(upstream_id, safe='')}",
                    {"name": clean_name},
                    key=key,
                    key_only=True,
                    timeout=OFFICIAL_DICTIONARY_TIMEOUT,
                )
            updated[key_id] = {
                "id": upstream_id,
                "version_id": version_id,
                "rules_num": len(cleaned),
            }
        with self.official_dictionary_lock:
            entries = self._dictionary_entries_locked()
            if dictionary_id in entries:
                entries[dictionary_id] = {
                    "name": clean_name,
                    "rules_num": len(cleaned),
                    "updated_at": time.time(),
                    "upstream": updated,
                }
                self._store_official_dictionaries(entries)
        return {
            "dictionary_id": dictionary_id,
            "name": clean_name,
            "rules_num": len(cleaned),
        }

    def official_dictionary_archive(self, dictionary_id: str) -> dict:
        with self.official_dictionary_lock:
            entries = self._dictionary_entries_locked()
            entry = entries.pop(dictionary_id, None)
            if entry is not None:
                self._store_official_dictionaries(entries)
        if entry is None:
            raise OfficialDictionaryUnknown(dictionary_id)
        for key_id, record in (entry.get("upstream") or {}).items():
            key = self._official_key_by_id(key_id)
            if key is None:
                continue
            self._dictionary_archive_upstream(key, str(record.get("id") or ""))
        return {"dictionary_id": dictionary_id, "archived": True}

    def official_dictionary_locators(
        self, dictionary_ids: list[str] | None, key: str
    ) -> list[dict]:
        ids = [str(item) for item in (dictionary_ids or [])]
        if not ids:
            return []
        key_id = self.official_key_id(key)
        with self.official_dictionary_lock:
            entries = self._dictionary_entries_locked()
            chosen: dict[str, dict] = {}
            for dict_id in ids:
                entry = entries.get(dict_id)
                if entry is None:
                    raise OfficialDictionaryUnknown(dict_id)
                upstream = (entry.get("upstream") or {}).get(key_id)
                if not isinstance(upstream, dict) or not upstream.get("id"):
                    raise OfficialDictionaryKeyMissing(key_id)
                chosen[dict_id] = upstream
        return [
            {
                "pronunciation_dictionary_id": str(chosen[dict_id].get("id") or ""),
                "version_id": str(chosen[dict_id].get("version_id") or ""),
            }
            for dict_id in ids
        ]

    def official_dictionary_fingerprint(self, dictionary_ids: list[str] | None) -> str:
        """Cache component: an edited dictionary must not return old audio."""
        ids = [str(item) for item in (dictionary_ids or [])]
        if not ids:
            return ""
        with self.official_dictionary_lock:
            entries = self._dictionary_entries_locked()
            parts = []
            for dict_id in ids:
                entry = entries.get(dict_id) or {}
                parts.append(
                    f"{dict_id}:{entry.get('rules_num')}:{int(entry.get('updated_at') or 0)}"
                )
        return ",".join(parts)

    # ---- shared voice library (community voices added to the account) ----
    def official_voice_slots(self, key: str) -> tuple[int, int] | None:
        """(used, limit) voice slots for one account, cached briefly.

        The answer must come from this key: falling back to the other account
        would cache its numbers under this one's name.
        """
        key_id = self.official_key_id(key)
        now = time.time()
        with self.official_slots_lock:
            cached = self.official_slots_cache.get(key_id)
            if cached and now - cached[0] < OFFICIAL_LIBRARY_SLOT_TTL:
                return cached[1], cached[2]
        if not self.official_key_available(key):
            return None
        try:
            payload = self.official_subscription(key=key, key_only=True)
        except OfficialAPIError:
            return None
        try:
            used = int(payload.get("voice_slots_used") or 0)
            limit = int(payload.get("voice_limit") or 0)
        except (TypeError, ValueError):
            return None
        with self.official_slots_lock:
            self.official_slots_cache[key_id] = (now, used, limit)
        return used, limit

    def official_library_quota(self) -> dict:
        """Voice slots and the monthly edit budget across the pool, for admins.

        Every account is read on its own: the two pooled accounts share nothing
        but the site, so one account's exhausted budget must not hide the
        other's room. A stalled account reports nulls instead of failing the
        whole page.
        """
        accounts = []
        for key in self.cfg.official_keys:
            slots = self.official_voice_slots(key)
            entry = {
                "key": self.official_key_id(key)[:8],
                "used": None,
                "limit": None,
                "reserve": OFFICIAL_LIBRARY_SLOT_RESERVE,
                "edits_used": None,
                "edits_limit": None,
                "edits_reset_unix": 0,
            }
            if slots is not None:
                entry["used"], entry["limit"] = slots
            subscription = None
            if key in self.official_keys_available():
                try:
                    subscription = self.official_subscription(key=key, key_only=True)
                except OfficialAPIError:
                    subscription = None
            if isinstance(subscription, dict):
                try:
                    entry["edits_used"] = int(subscription["voice_add_edit_counter"])
                    entry["edits_limit"] = int(subscription["max_voice_add_edits"])
                    entry["edits_reset_unix"] = int(
                        subscription.get("next_character_count_reset_unix") or 0
                    )
                except (KeyError, TypeError, ValueError):
                    pass
            accounts.append(entry)
        usable = sum(
            1
            for item in accounts
            if item["used"] is not None and item["limit"] - item["used"] > OFFICIAL_LIBRARY_SLOT_RESERVE
        )
        return {"accounts": accounts, "accounts_with_room": usable}

    def official_library_search(
        self,
        query: str = "",
        page: int = 0,
        language: str = "",
        gender: str = "",
        page_size: int = 20,
    ) -> dict:
        """Browse the community library on the official account itself.

        The reseller mirrors the same catalogue, but only this endpoint knows
        whether the voice is already on our account, which is what the admin
        page must show.
        """
        params = {
            "page_size": str(max(1, min(page_size, 50))),
            "page": str(max(0, page)),
        }
        if query:
            params["search"] = query
        if language:
            params["language"] = language
        if gender:
            params["gender"] = gender
        payload = self._official_json(
            "GET",
            "/v1/shared-voices?" + urllib.parse.urlencode(params),
            timeout=OFFICIAL_LIBRARY_TIMEOUT,
        )
        voices = payload.get("voices") if isinstance(payload, dict) else None
        if not isinstance(voices, list):
            raise OfficialAPIError(502)
        items = []
        for voice in voices:
            if not isinstance(voice, dict):
                continue
            owner = str(voice.get("public_owner_id") or "")
            voice_id = str(voice.get("voice_id") or "")
            if not owner or not voice_id:
                continue
            verified = voice.get("verified_languages")
            items.append(
                {
                    "public_owner_id": owner,
                    "voice_id": voice_id,
                    "name": str(voice.get("name") or ""),
                    "language": str(voice.get("language") or ""),
                    "gender": str(voice.get("gender") or ""),
                    "accent": str(voice.get("accent") or ""),
                    "age": str(voice.get("age") or ""),
                    "use_case": str(voice.get("use_case") or ""),
                    "description": str(voice.get("description") or ""),
                    "preview_url": str(voice.get("preview_url") or ""),
                    "image_url": str(voice.get("image_url") or ""),
                    "languages": [
                        str(item.get("language") or "")
                        for item in verified
                        if isinstance(item, dict)
                    ]
                    if isinstance(verified, list)
                    else [],
                    "added": bool(voice.get("is_added_by_user")),
                }
            )
        return {
            "voices": items,
            "has_more": bool(payload.get("has_more")),
            "page": page,
        }

    def official_shared_voice(self, voice_id: str) -> dict | None:
        """Look one id up in the community library.

        `search` is a text query, so the answer can contain near matches; only
        an entry whose own `voice_id` equals the requested id counts. A miss is
        None, while an unreadable library raises OfficialAPIError so the caller
        can tell "not there" from "could not ask" and not turn an outage into a
        rejection.
        """
        if not VOICE_ID_RE.fullmatch(voice_id or ""):
            return None
        params = {"search": voice_id, "page_size": "100"}
        payload = self._official_json(
            "GET",
            "/v1/shared-voices?" + urllib.parse.urlencode(params),
            timeout=OFFICIAL_SHARED_VOICE_TIMEOUT,
        )
        voices = payload.get("voices") if isinstance(payload, dict) else None
        if not isinstance(voices, list):
            raise OfficialAPIError(502)
        for voice in voices:
            if isinstance(voice, dict) and str(voice.get("voice_id") or "") == voice_id:
                return voice
        return None

    def official_voice_from_library(
        self,
        public_owner_id: str,
        shared_voice_id: str,
        name: str,
    ) -> dict:
        """Add a community voice to the account with the most free slots.

        Adding is what makes the voice speakable everywhere: it becomes a
        normal account voice, so the catalogue, the picker and synthesis need
        no further plumbing.
        """
        if not self.official_keys:
            raise OfficialAPIError(503)
        # Adding a commercial-library voice would turn it into a normal account
        # voice, and every model would then speak it at the flat price while
        # its creator still charges the account the extra rate. The 3x model
        # serves such a voice straight from the library without spending a
        # slot, so send the pool owner there instead of hiding the loss.
        try:
            shared = self.official_shared_voice(shared_voice_id)
        except OfficialAPIError:
            shared = None
        if shared is not None:
            rate = _as_float(shared.get("rate"), 1.0)
            if rate > OFFICIAL_SHARED_VOICE_MAX_RATE:
                shown = str(shared.get("name") or name or shared_voice_id)[:64]
                raise OfficialAPIError(
                    400,
                    detail=(
                        f"「{shown}」的创作者按商用价格收费（约普通音色的 {rate:g} 倍），"
                        "加进账号就只能按普通价格卖出，补不上这笔差价。"
                        f"用户把模型换成 {OFFICIAL_COMMERCIAL_MODEL} 就能直接用这个音色，"
                        "不需要加进音色池。"
                    ),
                )
        candidates: list[tuple[int, str]] = []
        for key in self.cfg.official_keys:
            slots = self.official_voice_slots(key)
            if slots is None:
                continue
            candidates.append((slots[1] - slots[0], key))
        # Most free slots first, so the pool spreads over both accounts.
        candidates.sort(key=lambda item: item[0], reverse=True)
        last_error: OfficialAPIError | None = None
        for room, key in candidates:
            if room <= OFFICIAL_LIBRARY_SLOT_RESERVE:
                continue
            key_id = self.official_key_id(key)
            try:
                payload = self._official_json(
                    "POST",
                    "/v1/voices/add/"
                    f"{urllib.parse.quote(public_owner_id, safe='')}/"
                    f"{urllib.parse.quote(shared_voice_id, safe='')}",
                    {"new_name": name},
                    key=key,
                    key_only=True,
                    timeout=OFFICIAL_LIBRARY_TIMEOUT,
                )
            except OfficialAPIError as exc:
                # A refusal here means "this account cannot take another one".
                with self.official_slots_lock:
                    self.official_slots_cache.pop(key_id, None)
                if exc.status in (400, 409, 422):
                    last_error = exc
                    continue
                raise
            voice_id = payload.get("voice_id") if isinstance(payload, dict) else ""
            if not isinstance(voice_id, str) or not voice_id:
                raise OfficialAPIError(502, detail="add response lacks a voice id")
            with self.official_slots_lock:
                self.official_slots_cache.pop(key_id, None)
            self.remember_official_voice_key(voice_id, key)
            self.remember_official_voice_holder(voice_id, key)
            return {"voice_id": voice_id, "key_id": key_id}
        if last_error is not None:
            # The accounts were tried and refused. Only a real lack of room may
            # look like 409, because the gateway answers it by evicting an idle
            # voice; any other refusal must not cost someone their slot.
            raise OfficialAPIError(
                400, detail=last_error.detail or "上游拒绝了这次添加"
            )
        raise OfficialAPIError(
            409, detail="每个官方账号的音色位都留给用户克隆了，先移出几个音色再试"
        )

    def official_voice_delete(self, voice_id: str) -> dict:
        """Remove a voice and every mirrored copy; 404 elsewhere is fine."""
        if not self.official_keys:
            raise OfficialAPIError(503)
        voice_id = str(voice_id or "").strip()
        if not VOICE_ID_RE.fullmatch(voice_id):
            raise OfficialAPIError(400, detail="invalid voice id")
        with self.official_mirrors_lock:
            mirrors = dict(self.official_mirrors.get(voice_id, {}))
        removed = False
        # The site id and each copy's id live on different accounts, so every
        # id is offered to every account; the account that does not hold it
        # answers 400 ("voice was not found"), which only means "next".
        for candidate in (voice_id, *mirrors.values()):
            for key in self.cfg.official_keys:
                try:
                    self._official_json(
                        "DELETE",
                        f"/v1/voices/{urllib.parse.quote(candidate, safe='')}",
                        key=key,
                        key_only=True,
                        timeout=OFFICIAL_LIBRARY_TIMEOUT,
                    )
                except OfficialAPIError as exc:
                    if exc.status in (400, 404):
                        continue
                    raise
                removed = True
                with self.official_slots_lock:
                    self.official_slots_cache.pop(self.official_key_id(key), None)
        self.forget_official_mirror(voice_id)
        self.forget_official_voice_holder(voice_id)
        if not removed:
            raise OfficialAPIError(404, detail="这个音色已经不在任何账号上了")
        return {"voice_id": voice_id, "removed": True}

    def official_request(
        self,
        request: urllib.request.Request | Callable[[str], urllib.request.Request],
        timeout: float,
        max_bytes: int,
        key: str | None = None,
        key_only: bool = False,
        order: tuple[str, ...] = (),
        block_forbidden: bool = True,
    ) -> tuple[bytes, str, str]:
        """Send one official request, moving to the next key when refused.

        A 401/402/403 means the call was not served, so it was not charged and
        another account may take it; that key then rests. A 404 may mean the
        voice lives on the other account, so it moves on without resting the
        key. Transport failures are never retried here: the request may have
        run upstream and only the answer was lost.

        `request` may be a factory taking the key about to be used, for bodies
        that depend on the account (pronunciation dictionary locators). A
        factory that reports the dictionary missing on that account hands the
        call to the next key. `key_only` bounds the call to the preferred key,
        which dictionary bookkeeping needs: creating on another account would
        mislabel where the object lives. `order` ranks the accounts before the
        blind round-robin, so a caller that knows the balances decides which
        one serves first.

        Returns the body, its Content-Type and the key that served it.
        """
        tried: set[str] = set()
        busy_rounds = 0
        preferred = key
        # A voice-scoped 401 says this voice needs verification. The other
        # accounts answer voice_not_found for it, so remembering the real
        # reason keeps the final answer about the voice instead of a 404.
        denied_detail = ""
        while True:
            chosen = self.pick_official_key(
                prefer=key, skip=frozenset(tried), only=key_only, order=order
            )
            key = None
            tried.add(chosen)
            if callable(request):
                try:
                    attempt = request(chosen)
                except OfficialDictionaryKeyMissing:
                    continue
            else:
                attempt = request
            attempt.add_header("xi-api-key", chosen)
            try:
                with self.official_opener.open(attempt, timeout=timeout) as response:
                    return (
                        response.read(max_bytes + 1),
                        (response.headers.get("Content-Type") or "").lower(),
                        chosen,
                    )
            except urllib.error.HTTPError as exc:
                status = exc.code
                detail = official_error_detail(exc)
                exc.close()
                voice_denied = is_voice_access_denied_detail(detail)
                if voice_denied:
                    denied_detail = detail
                if status in OFFICIAL_KEY_FAILURE_STATUSES and not voice_denied and (status != 403 or block_forbidden):
                    LOG.warning(
                        "official key %s refused the request: status=%s",
                        self.official_key_id(chosen)[:8],
                        status,
                    )
                    self.block_official_key(chosen)
                # A 400 that says the voice was not found means the same thing
                # as a 404 here: this account does not hold it, and another
                # pooled account might. Every other 400 is a validation error
                # and must surface unchanged.
                if not key_only and (
                    (status in OFFICIAL_KEY_FAILURE_STATUSES and not voice_denied and (status != 403 or block_forbidden))
                    or voice_denied
                    or status in OFFICIAL_KEY_SWITCH_STATUSES
                    or (status == 400 and is_voice_not_found_detail(detail))
                ):
                    untried = [
                        other
                        for other in self.official_keys_available()
                        if other not in tried
                    ]
                    if untried:
                        continue
                if status in OFFICIAL_KEY_BUSY_STATUSES:
                    untried = [
                        other
                        for other in self.official_keys_available()
                        if other not in tried
                    ]
                    if untried and not key_only:
                        continue
                    if busy_rounds < 1:
                        busy_rounds += 1
                        LOG.info("official upstream busy (429); retrying after %.1fs", OFFICIAL_BUSY_RETRY_DELAY)
                        time.sleep(OFFICIAL_BUSY_RETRY_DELAY)
                        tried.clear()
                        key = preferred
                        continue
                if denied_detail:
                    # Every account was tried; the reason the owner account
                    # gave (needs verification) explains this better than the
                    # voice_not_found the other accounts answered with.
                    raise OfficialAPIError(401, detail=denied_detail) from None
                raise OfficialAPIError(status, detail=detail) from None
            except (urllib.error.URLError, socket.timeout, TimeoutError):
                raise OfficialAPIError() from None

    def official_read_available(self) -> bool:
        with self.official_read_lock:
            return self.official_read_open_until <= time.time()

    def _official_read_result(self, ok: bool) -> None:
        """Track the official read side so a stalled API fails in microseconds.

        Only GETs are tracked: during the 2026-11-19 stall every keyed read
        hung with zero bytes while POST /v1/text-to-speech kept working, so a
        breaker over the POST path would have broken the one thing that still
        worked. A 4xx counts as alive — the socket answered.
        """
        with self.official_read_lock:
            if ok:
                self.official_read_failures = 0
                self.official_read_open_until = 0.0
                return
            self.official_read_failures += 1
            if self.official_read_failures >= OFFICIAL_READ_BREAKER_FAILURES:
                self.official_read_failures = 0
                self.official_read_open_until = time.time() + OFFICIAL_READ_BREAKER_TTL

    def _official_json(
        self,
        method: str,
        path: str,
        body: dict | None = None,
        timeout: float | None = None,
        max_bytes: int = MAX_BODY,
        form: tuple[bytes, str] | None = None,
        key: str | None = None,
        key_only: bool = False,
        block_forbidden: bool = True,
    ) -> dict | list:
        if not self.official_keys and key is None:
            raise OfficialAPIError(503)
        data = None
        headers = {
            "Accept": "application/json",
            "User-Agent": USER_AGENT,
        }
        if body is not None:
            data = json.dumps(body, separators=(",", ":")).encode()
            headers["Content-Type"] = "application/json"
        elif form is not None:
            data, headers["Content-Type"] = form
        read = method == "GET"
        if read and not self.official_read_available():
            raise OfficialAPIError()
        request = urllib.request.Request(
            self.cfg.official.base_url + path,
            data=data,
            method=method,
            headers=headers,
        )
        try:
            payload, _mime, _key = self.official_request(
                request, timeout or self.cfg.request_timeout, max_bytes, key,
                key_only=key_only, block_forbidden=block_forbidden,
            )
        except OfficialAPIError as exc:
            if read:
                # A transport failure (no HTTP status) is what opens the breaker;
                # a status means the endpoint answered.
                self._official_read_result(bool(exc.status))
            raise
        if read:
            self._official_read_result(True)
        if len(payload) > max_bytes:
            raise OfficialAPIError(502)
        try:
            data = json.loads(payload or b"{}")
        except (ValueError, UnicodeDecodeError):
            raise OfficialAPIError(502) from None
        if not isinstance(data, (dict, list)):
            raise OfficialAPIError(502)
        return data

    def official_models(self) -> frozenset[str]:
        # The listing is a small JSON document; a stalled connection answers
        # with nothing at all, so the request timeout of 20 s only bought the
        # caller wait time before the same failure.
        payload = self._official_json(
            "GET", "/v1/models", timeout=OFFICIAL_ELEVENLABS_VOICE_TIMEOUT
        )
        if not isinstance(payload, list):
            raise OfficialAPIError(502)
        return frozenset(
            str(item["model_id"])
            for item in payload
            if isinstance(item, dict)
            and item.get("can_do_text_to_speech") is True
            and isinstance(item.get("model_id"), str)
            and item["model_id"]
        )

    def official_audio_effects_catalog(self) -> dict:
        """The filter presets, reverb spaces and noise beds TTS may reference.

        Every entry keeps only its id, display name and description: the caller
        renders three dropdowns, and the raw document carries many more fields.
        """
        payload = self._official_json(
            "GET",
            "/v1/audio-effects/catalog",
            timeout=OFFICIAL_ELEVENLABS_VOICE_TIMEOUT,
        )
        if not isinstance(payload, dict):
            raise OfficialAPIError(502)
        catalog: dict[str, list[dict]] = {}
        for group, id_key in (
            ("filter_presets", "filter_preset_id"),
            ("environments", "environment_id"),
            ("background_noises", "background_noise_id"),
        ):
            items = payload.get(group)
            entries = []
            if isinstance(items, list):
                for item in items:
                    if not isinstance(item, dict) or not item.get(id_key):
                        continue
                    entries.append(
                        {
                            "id": str(item[id_key]),
                            "name": str(item.get("name") or item[id_key]),
                            "description": str(item.get("description") or ""),
                        }
                    )
            catalog[group] = entries
        return catalog

    def official_realtime_token(self, key: str, max_duration_seconds: int) -> dict:
        """Mint a single-use token for a browser-side realtime Scribe session.

        The token is consumed by one WebSocket handshake and lives 15 minutes,
        so a browser never needs a long-lived key. Whichever pooled account
        mints the token also bills the transcription session.
        """
        query = ""
        if max_duration_seconds:
            query = f"?max_session_duration_seconds={int(max_duration_seconds)}"
        payload = self._official_json(
            "POST",
            "/v1/single-use-token/realtime_scribe" + query,
            timeout=OFFICIAL_ELEVENLABS_VOICE_TIMEOUT,
            key=key,
        )
        token = ""
        if isinstance(payload, dict):
            token = str(payload.get("token") or "").strip()
        if not token:
            raise OfficialAPIError(502)
        return {"token": token}

    def official_voice(self, voice_id: str, key: str | None = None) -> dict:
        payload = self._official_json(
            "GET",
            f"/v1/voices/{urllib.parse.quote(voice_id, safe='')}",
            timeout=OFFICIAL_ELEVENLABS_VOICE_TIMEOUT,
            key=key,
        )
        # The old shared-library ids are answered with the voice they were
        # migrated to, so `voice_id` here is legitimately NOT the id we asked
        # for (the documented Rachel id answers with a voice called Janet).
        # Demanding equality turned every documented id that this account has
        # migrated into a 502, which is why clients written against the
        # official docs kept failing on voices that synthesize perfectly well.
        if not isinstance(payload, dict) or not payload.get("voice_id"):
            raise OfficialAPIError(502)
        return payload

    def official_voice_list(self, key: str | None = None) -> dict[str, dict]:
        """Every voice the pool can speak: the union of all accounts.

        Clones live on one account and curated community voices are added to
        whichever account has room, so reading a single account left half of
        them out of the catalogue. An account that cannot answer is skipped;
        only a total failure is an error.
        """
        if key is not None:
            return self._official_voice_list_one(key)
        merged: dict[str, dict] = {}
        holders: dict[str, set[str]] = {}
        answers = 0
        for pooled in self.cfg.official_keys:
            try:
                listing = self._official_voice_list_one(pooled)
            except OfficialAPIError:
                continue
            answers += 1
            pooled_id = self.official_key_id(pooled)
            for voice_id in listing:
                holders.setdefault(voice_id, set()).add(pooled_id)
            # The same voice can carry a different name on each account
            # ("James Gao - Calm…" on one, "James " on the other). Letting the
            # later account overwrite the earlier one renamed voices in the
            # picker whenever both accounts happened to answer, and broke the
            # names users had already typed. Keep the first account's entry
            # and remember the other names so they still resolve.
            for voice_id, item in listing.items():
                kept = merged.get(voice_id)
                if kept is None:
                    merged[voice_id] = dict(item)
                    continue
                other = str(item.get("name") or "").strip()
                names = list(kept.get("alt_names") or [])
                if other and other != str(kept.get("name") or "").strip() and other not in names:
                    names.append(other)
                    kept["alt_names"] = names
        if not answers and self.cfg.official_keys:
            raise OfficialAPIError()
        # A voice whose original account left the pool lives on only as its
        # copies, which the listing shows under their own ids. Callers keep
        # the site id, so list it under that id too, or the site would call
        # a rescued voice "not official".
        for voice_id, mirrors in self.official_mirror_snapshot().items():
            if voice_id in merged:
                continue
            for mirror_id in mirrors.values():
                if mirror_id in merged:
                    merged[voice_id] = {**merged[mirror_id], "voice_id": voice_id}
                    break
        # Only a full listing may replace the holder map: an account that did
        # not answer would otherwise look like an account that lost its voices,
        # and the balance gate would refuse a voice it could still speak.
        if answers == len(self.cfg.official_keys):
            with self.official_voice_holders_lock:
                self.official_voice_holders = {
                    voice_id: frozenset(keys) for voice_id, keys in holders.items()
                }
            # A mirrored copy carries its own id, so the listing cannot say
            # that the site voice is held by that account. The registry can.
            for voice_id, mirrors in self.official_mirror_snapshot().items():
                for key_id in mirrors:
                    self.remember_official_voice_holder_id(voice_id, key_id)
        return merged

    def _official_voice_list_one(self, key: str) -> dict[str, dict]:
        payload = self._official_json(
            "GET", "/v1/voices", timeout=OFFICIAL_ELEVENLABS_VOICE_TIMEOUT, key=key
        )
        voices = payload.get("voices") if isinstance(payload, dict) else None
        if not isinstance(voices, list):
            raise OfficialAPIError(502)
        index = {}
        for item in voices:
            if (
                isinstance(item, dict)
                and isinstance(item.get("voice_id"), str)
                and item["voice_id"]
            ):
                index[item["voice_id"]] = item
        return index

    def official_json_post(
        self,
        path: str,
        body: dict,
        timeout: float,
        max_bytes: int = MAX_BODY,
        key: str | None = None,
    ) -> dict | list:
        return self._official_json("POST", path, body, timeout, max_bytes, key=key)

    def official_user(self, key: str | None = None) -> dict:
        payload = self._official_json(
            "GET", "/v1/user", timeout=OFFICIAL_ACCOUNT_TIMEOUT, key=key
        )
        if not isinstance(payload, dict):
            raise OfficialAPIError(502)
        return payload

    def official_subscription(self, key: str | None = None, key_only: bool = False) -> dict:
        payload = self._official_json(
            "GET",
            "/v1/user/subscription",
            timeout=OFFICIAL_ACCOUNT_TIMEOUT,
            key=key,
            key_only=key_only,
        )
        if not isinstance(payload, dict):
            raise OfficialAPIError(502)
        return payload

    def official_workspace_revoke(self, email: str, key: str | None = None) -> dict:
        """Remove both a pending invitation and an accepted workspace member.

        The two states are not mutually exclusive after a lost response, so
        both idempotent deletes are attempted. A 404 means that state was
        already gone; anything else leaves the package account bound so the
        gateway can retry instead of returning a workspace with outside access.
        """
        for path in ("/v1/workspace/invites", "/v1/workspace/members"):
            try:
                self._official_json(
                    "DELETE", path, body={"email": email},
                    timeout=OFFICIAL_ACCOUNT_TIMEOUT, key=key,
                    key_only=True, block_forbidden=False,
                )
            except OfficialAPIError as exc:
                if exc.status != 404:
                    raise
        return {"status": "ok"}

    def official_workspace_invite(self, email: str, key: str | None = None) -> dict:
        """Ask the workspace behind `key` to email an invitation to `email`.

        ElevenLabs answers 400 when the address already belongs to the
        workspace; the caller tells that apart from a real refusal by the
        detail text, so a retry after a lost answer is harmless.
        """
        payload = self._official_json(
            "POST",
            "/v1/workspace/invites/add",
            body={"email": email},
            timeout=OFFICIAL_ACCOUNT_TIMEOUT,
            key=key,
            key_only=True,
            block_forbidden=False,
        )
        if not isinstance(payload, dict):
            raise OfficialAPIError(502)
        return payload

    def official_voice_add(self, name: str, samples, key: str | None = None) -> str:
        """Create an Instant Voice Clone from one or more samples.

        A voice cloned on the provider's own site keeps every take it was
        built from, and more clean audio is the only thing that makes an
        instant clone sound like its source. Rebuilding a stowed voice from a
        single take would hand the user back a worse voice than the one we
        took away, so every kept sample goes out in the same request.

        `key` names the account the clone must land on; without one the pool
        round-robins, which spreads clones without regard to who can pay for
        them.
        """
        parts = [
            (str(filename or ""), str(content_type or ""), sample)
            for filename, content_type, sample in samples
            if sample
        ]
        if not parts:
            raise OfficialAPIError(400)
        boundary = "vibi-" + os.urandom(16).hex()
        body = bytearray(
            (
                f"--{boundary}\r\n"
                'Content-Disposition: form-data; name="name"\r\n\r\n'
                f"{name}\r\n"
            ).encode()
        )
        for index, (filename, content_type, sample) in enumerate(parts, 1):
            # The filename only tells the provider the container; a user's
            # non-ASCII or quoted name must not break the part header.
            _, dot, extension = filename.rpartition(".")
            safe_extension = re.sub(r"[^A-Za-z0-9]", "", extension)[:8] if dot else ""
            safe_name = f"sample{index}." + safe_extension if safe_extension else f"sample{index}"
            body += (
                f"--{boundary}\r\n"
                f'Content-Disposition: form-data; name="files"; filename="{safe_name}"\r\n'
                f"Content-Type: {content_type}\r\n\r\n"
            ).encode()
            body += sample + b"\r\n"
        body += f"--{boundary}--\r\n".encode()
        payload = self._official_json(
            "POST",
            "/v1/voices/add",
            timeout=OFFICIAL_CLONE_TIMEOUT,
            form=(body, f"multipart/form-data; boundary={boundary}"),
            key=key,
            key_only=key is not None,
        )
        voice_id = payload.get("voice_id") if isinstance(payload, dict) else None
        if not isinstance(voice_id, str) or not VOICE_ID_RE.fullmatch(voice_id):
            raise OfficialAPIError(502)
        if key:
            # The clone took one slot; a later placement must not choose by
            # the count from before it existed.
            with self.official_slots_lock:
                self.official_slots_cache.pop(self.official_key_id(key), None)
        if payload.get("requires_verification") is True:
            self.mark_voice_verification(voice_id)
        return voice_id

    def official_sample_audio(self, voice_id: str, sample_id: str, key: str) -> bytes:
        """One kept take of a clone, as the provider stored it."""
        request = urllib.request.Request(
            self.cfg.official.base_url
            + f"/v1/voices/{urllib.parse.quote(voice_id, safe='')}"
            f"/samples/{urllib.parse.quote(sample_id, safe='')}/audio",
            headers={"Accept": "audio/*", "User-Agent": USER_AGENT},
        )
        audio, _mime, _key = self.official_request(
            request, OFFICIAL_ELEVENLABS_VOICE_TIMEOUT, MAX_AUDIO, key, key_only=True
        )
        return audio

    def official_voice_edit(self, voice_id: str, name: str) -> None:
        """Rename a voice in place; the id and the sample stay the same."""
        self._official_json(
            "PATCH",
            f"/v1/voices/{urllib.parse.quote(voice_id, safe='')}",
            {"name": name},
            timeout=OFFICIAL_ELEVENLABS_VOICE_TIMEOUT,
        )

    def official_voice_labels(
        self, voice_id: str, name: str, labels: dict[str, str], key: str
    ) -> None:
        """Attach display labels to a clone (metadata only, never the voice).

        The provider's edit endpoint is multipart and requires the name on
        every call; `labels` travels as one JSON-encoded form field.
        """
        boundary = "vibi-" + os.urandom(16).hex()
        body = bytearray(
            (
                f"--{boundary}\r\n"
                'Content-Disposition: form-data; name="name"\r\n\r\n'
                f"{name}\r\n"
                f"--{boundary}\r\n"
                'Content-Disposition: form-data; name="labels"\r\n\r\n'
                f"{json.dumps(labels, ensure_ascii=False)}\r\n"
                f"--{boundary}--\r\n"
            ).encode()
        )
        self._official_json(
            "POST",
            f"/v1/voices/{urllib.parse.quote(voice_id, safe='')}/edit",
            timeout=OFFICIAL_ELEVENLABS_VOICE_TIMEOUT,
            form=(bytes(body), f"multipart/form-data; boundary={boundary}"),
            key=key,
            key_only=key is not None,
        )

    def official_audio(
        self, path: str, body: dict, timeout: float, key: str | None = None
    ) -> bytes:
        """POST a JSON body to an official audio endpoint and return the file.

        Same error contract as official_speech: a 5xx or a timeout may still
        have been charged upstream, so the caller must not retry blindly.
        """
        if not self.official_keys:
            raise OfficialAPIError(503)
        request = urllib.request.Request(
            self.cfg.official.base_url + path,
            data=json.dumps(body, separators=(",", ":")).encode(),
            method="POST",
            headers={
                "Accept": "audio/mpeg",
                "Content-Type": "application/json",
                "User-Agent": USER_AGENT,
            },
        )
        try:
            audio, mime, _key = self.official_request(request, timeout, MAX_AUDIO, key)
        except OfficialAPIError as exc:
            raise OfficialAPIError(
                exc.status,
                generation_request=True,
                submit_unknown=exc.status == 0 or exc.status >= 500,
                detail=exc.detail,
            ) from None
        if not mime.startswith("audio/"):
            raise OfficialAPIError(502, generation_request=True, submit_unknown=True)
        if not audio or len(audio) > MAX_AUDIO:
            raise OfficialAPIError(502, generation_request=True, submit_unknown=True)
        return audio

    def official_raw(
        self,
        path: str,
        body: bytes,
        content_type: str,
        timeout: float,
        key: str | None = None,
    ) -> tuple[bytes, str]:
        """POST a pre-encoded body (multipart) to the official API.

        Returns the response body and its Content-Type. Uploads are stateless
        transformations, so unlike official_audio a failure here is always safe
        to retry from the caller's point of view.
        """
        if not self.official_keys:
            raise OfficialAPIError(503)
        request = urllib.request.Request(
            self.cfg.official.base_url + path,
            data=body,
            method="POST",
            headers={
                "Accept": "application/json, audio/mpeg",
                "Content-Type": content_type,
                "User-Agent": USER_AGENT,
            },
        )
        try:
            payload, mime, _key = self.official_request(
                request, timeout, MAX_UPLOAD, key
            )
        except OfficialAPIError as exc:
            if exc.status == 0:
                raise OfficialAPIError(504, generation_request=True) from None
            # 4xx is the caller's own fault (short clip, empty text), so it maps
            # to a 400 instead of collapsing into a generic upstream failure.
            raise OfficialAPIError(
                exc.status, generation_request=True, detail=exc.detail
            ) from None
        if not payload or len(payload) > MAX_UPLOAD:
            raise OfficialAPIError(502)
        return payload, mime

    def fish_clone(
        self,
        account: FishAccount,
        voice: str,
        sample: bytes,
        labels: dict | None = None,
        title: str = "",
        description: str = "",
        texts: list[str] | None = None,
        voice_design_signatures: list[str] | None = None,
    ) -> tuple[str, list[str]]:
        """Create a private fast clone on Fish Audio and return its reference id."""
        if sample.startswith(b"RIFF"):
            content_type, filename = "audio/wav", "sample.wav"
        elif sample.startswith(b"OggS"):
            content_type, filename = "audio/ogg", "sample.opus"
        elif sample.startswith(b"fLaC"):
            content_type, filename = "audio/flac", "sample.flac"
        elif sample.startswith(b"ID3") or sample[0:1] == b"\xff":
            content_type, filename = "audio/mpeg", "sample.mp3"
        else:
            # Video containers and unknown bytes are not worth a round trip.
            raise ValueError("sample is not a format Fish Audio clones")
        boundary = uuid.uuid4().hex
        fields = []
        for name, value in (
            ("type", "tts"),
            ("title", title or f"vibi-{voice[:16]}"),
            ("train_mode", "fast"),
            ("visibility", "private"),
        ):
            fields.append(
                (
                    f"--{boundary}\r\nContent-Disposition: form-data; "
                    f'name="{name}"\r\n\r\n{value}\r\n'
                ).encode()
            )
        if description:
            fields.append(
                (
                    f"--{boundary}\r\nContent-Disposition: form-data; "
                    f'name="description"\r\n\r\n{description}\r\n'
                ).encode()
            )
        for text in texts or []:
            fields.append(
                (
                    f"--{boundary}\r\nContent-Disposition: form-data; "
                    f'name="texts"\r\n\r\n{text}\r\n'
                ).encode()
            )
        for signature in voice_design_signatures or []:
            fields.append(
                (
                    f"--{boundary}\r\nContent-Disposition: form-data; "
                    f'name="voice_design_signatures"\r\n\r\n{signature}\r\n'
                ).encode()
            )
        for tag in fish_voice_tags(labels):
            fields.append(
                (
                    f"--{boundary}\r\nContent-Disposition: form-data; "
                    f'name="tags"\r\n\r\n{tag}\r\n'
                ).encode()
            )
        fields.append(
            (
                f"--{boundary}\r\nContent-Disposition: form-data; "
                f'name="voices"; filename="{filename}"\r\n'
                f"Content-Type: {content_type}\r\n\r\n"
            ).encode()
            + sample
            + b"\r\n"
        )
        fields.append(f"--{boundary}--\r\n".encode())
        request = urllib.request.Request(
            account.base_url + "/model",
            data=b"".join(fields),
            method="POST",
            headers={
                "Authorization": "Bearer " + account.api_key,
                "Content-Type": "multipart/form-data; boundary=" + boundary,
                "Accept": "application/json",
            },
        )
        try:
            with self.opener.open(request, timeout=FISH_TIMEOUT) as response:
                payload = json.loads(response.read(65536).decode("utf-8", "replace"))
        except urllib.error.HTTPError as exc:
            raise FishAPIError(exc.code) from None
        except (urllib.error.URLError, socket.timeout, TimeoutError, OSError):
            raise FishAPIError(0) from None
        reference_id = payload.get("_id") if isinstance(payload, dict) else None
        if not isinstance(reference_id, str) or not reference_id:
            raise ValueError("fish clone returned no model id")
        languages = [
            str(item)
            for item in (payload.get("languages") or [])
            if str(item).strip()
        ] if isinstance(payload, dict) else []
        return reference_id, languages

    def fish_voice_design(self, account: FishAccount, payload: dict) -> dict:
        """Generate voice-design candidates on the account that will own them."""
        request = urllib.request.Request(
            account.base_url + "/v1/voice-design",
            data=json.dumps(payload, separators=(",", ":")).encode(),
            method="POST",
            headers={
                "Authorization": "Bearer " + account.api_key,
                "Content-Type": "application/json",
                "model": "voice-design-1",
                "Accept": "application/json",
            },
        )
        try:
            with self.opener.open(request, timeout=FISH_TIMEOUT) as response:
                result = json.loads(response.read(MAX_UPSTREAM_JSON).decode("utf-8", "replace"))
        except urllib.error.HTTPError as exc:
            LOG.warning(
                "fish voice design failed account=%s status=%s detail=%s",
                account.account_id,
                exc.code,
                fish_error_detail(exc, account.api_key) or "none",
            )
            raise FishAPIError(exc.code) from None
        except (urllib.error.URLError, socket.timeout, TimeoutError, OSError, ValueError):
            raise FishAPIError(0) from None
        if not isinstance(result, dict) or not isinstance(result.get("candidates"), list):
            raise FishAPIError(502)
        return result

    def fish_voice_metadata(self, account: FishAccount, reference_id: str) -> dict:
        request = urllib.request.Request(
            account.base_url + "/model/" + urllib.parse.quote(reference_id, safe=""),
            method="GET",
            headers={
                "Authorization": "Bearer " + account.api_key,
                "Accept": "application/json",
            },
        )
        try:
            with self.opener.open(request, timeout=FISH_TIMEOUT) as response:
                payload = json.loads(response.read(65536).decode("utf-8", "replace"))
        except urllib.error.HTTPError as exc:
            raise FishAPIError(exc.code) from None
        except (urllib.error.URLError, socket.timeout, TimeoutError, OSError, ValueError):
            raise FishAPIError(0) from None
        return payload if isinstance(payload, dict) else {}

    def fish_update_tags(
        self, account: FishAccount, reference_id: str, tags: list[str], title: str = ""
    ) -> None:
        if not tags and not title:
            return
        boundary = uuid.uuid4().hex
        body = bytearray()
        if title:
            body.extend(
                (
                    f"--{boundary}\r\nContent-Disposition: form-data; "
                    f'name="title"\r\n\r\n{title}\r\n'
                ).encode()
            )
        for tag in tags:
            body.extend(
                (
                    f"--{boundary}\r\nContent-Disposition: form-data; "
                    f'name="tags"\r\n\r\n{tag}\r\n'
                ).encode()
            )
        body.extend(f"--{boundary}--\r\n".encode())
        request = urllib.request.Request(
            account.base_url + "/model/" + urllib.parse.quote(reference_id, safe=""),
            data=bytes(body),
            method="PATCH",
            headers={
                "Authorization": "Bearer " + account.api_key,
                "Content-Type": "multipart/form-data; boundary=" + boundary,
                "Accept": "application/json",
            },
        )
        try:
            with self.opener.open(request, timeout=FISH_TIMEOUT) as response:
                response.read()
        except urllib.error.HTTPError as exc:
            raise FishAPIError(exc.code) from None
        except (urllib.error.URLError, socket.timeout, TimeoutError, OSError):
            raise FishAPIError(0) from None

    def fish_delete(self, account: FishAccount, reference_id: str) -> None:
        request = urllib.request.Request(
            account.base_url + "/model/" + urllib.parse.quote(reference_id, safe=""),
            method="DELETE",
            headers={
                "Authorization": "Bearer " + account.api_key,
                "Accept": "application/json",
            },
        )
        try:
            with self.opener.open(request, timeout=FISH_TIMEOUT) as response:
                response.read()
        except urllib.error.HTTPError as exc:
            if exc.code != 404:
                raise FishAPIError(exc.code) from None
        except (urllib.error.URLError, socket.timeout, TimeoutError, OSError):
            raise FishAPIError(0) from None

    def fish_speech_body(
        self,
        reference_id: str,
        text: str,
        language: str | None = None,
        settings: dict | None = None,
        dictionaries: list[dict] | None = None,
        latency: str | None = None,
    ) -> dict:
        body = {
            "text": text,
            "reference_id": reference_id,
            "format": "mp3",
            "mp3_bitrate": 128,
            "sample_rate": 44100,
        }
        if latency in ("low", "balanced", "normal"):
            body["latency"] = latency
        if language:
            body["language"] = language
        settings = settings or {}
        prosody = {}
        try:
            speed = float(settings.get("speed"))
        except (TypeError, ValueError):
            speed = 1.0
        if speed != 1.0:
            prosody["speed"] = max(0.5, min(2.0, speed))
        try:
            stability = float(settings.get("stability"))
        except (TypeError, ValueError):
            stability = 0.5
        if "stability" in settings:
            # Fish's ElevenLabs compatibility layer maps stability to
            # temperature. S3 currently validates but ignores it; keeping the
            # mapping makes the same request portable to Fish models that honour
            # the field without inventing a new site-level setting.
            body["temperature"] = max(0.0, min(1.0, 1.0 - stability))
        if prosody:
            body["prosody"] = prosody
        if dictionaries:
            body["pronunciation_dictionary"] = dictionaries[:3]
        return body

    def fish_open_speech(
        self,
        account: FishAccount,
        reference_id: str,
        text: str,
        language: str | None = None,
        settings: dict | None = None,
        dictionaries: list[dict] | None = None,
    ):
        body = self.fish_speech_body(
            reference_id, text, language, settings, dictionaries, account.latency
        )
        request = urllib.request.Request(
            account.base_url + "/v1/tts",
            data=json.dumps(body).encode(),
            method="POST",
            headers={
                "Authorization": "Bearer " + account.api_key,
                "Content-Type": "application/json",
                "model": account.model or self.cfg.fish_model,
                "Accept": "audio/mpeg",
            },
        )
        try:
            return self.opener.open(request, timeout=FISH_TIMEOUT)
        except urllib.error.HTTPError as exc:
            raise FishAPIError(exc.code) from None
        except (urllib.error.URLError, socket.timeout, TimeoutError, OSError):
            raise FishAPIError(0) from None

    def fish_speech(
        self,
        account: FishAccount,
        reference_id: str,
        text: str,
        language: str | None = None,
        settings: dict | None = None,
        dictionaries: list[dict] | None = None,
    ) -> bytes:
        """Synthesize on Fish Audio with an existing clone or preset."""
        with self.fish_open_speech(
            account, reference_id, text, language, settings, dictionaries
        ) as response:
            data = response.read()
        if not data:
            raise FishAPIError(0)
        return data

    def fish_speech_with_timestamps(
        self,
        account: FishAccount,
        reference_id: str,
        text: str,
        language: str | None = None,
        settings: dict | None = None,
        dictionaries: list[dict] | None = None,
    ) -> dict:
        """Return ElevenLabs-shaped audio and alignment from Fish SSE events."""
        body = self.fish_speech_body(
            reference_id, text, language, settings, dictionaries, account.latency
        )
        request = urllib.request.Request(
            account.base_url + "/v1/tts/stream/with-timestamp",
            data=json.dumps(body).encode(),
            method="POST",
            headers={
                "Authorization": "Bearer " + account.api_key,
                "Content-Type": "application/json",
                "model": account.model or self.cfg.fish_model,
                "Accept": "text/event-stream",
            },
        )
        try:
            with self.opener.open(request, timeout=FISH_TIMEOUT) as response:
                raw = response.read()
        except urllib.error.HTTPError as exc:
            raise FishAPIError(exc.code) from None
        except (urllib.error.URLError, socket.timeout, TimeoutError, OSError):
            raise FishAPIError(0) from None

        audio = bytearray()
        alignments = {}
        for block in raw.decode("utf-8", "replace").replace("\r\n", "\n").split("\n\n"):
            data_lines = [
                line[5:].strip()
                for line in block.splitlines()
                if line.startswith("data:")
            ]
            if not data_lines:
                continue
            try:
                event = json.loads("\n".join(data_lines))
            except ValueError:
                continue
            if not isinstance(event, dict):
                continue
            encoded = event.get("audio_base64")
            if isinstance(encoded, str) and encoded:
                try:
                    audio.extend(base64.b64decode(encoded))
                except (ValueError, TypeError):
                    raise FishAPIError(502) from None
            alignment = event.get("alignment")
            if isinstance(alignment, dict):
                try:
                    chunk_seq = int(event.get("chunk_seq") or 0)
                    offset = float(event.get("chunk_audio_offset_sec") or 0.0)
                except (TypeError, ValueError):
                    raise FishAPIError(502) from None
                alignments[chunk_seq] = (offset, alignment)
        if not audio:
            raise FishAPIError(502)

        characters = []
        starts = []
        ends = []
        for chunk_seq in sorted(alignments):
            offset, alignment = alignments[chunk_seq]
            for segment in alignment.get("segments") or []:
                if not isinstance(segment, dict):
                    continue
                segment_text = str(segment.get("text") or "")
                if not segment_text:
                    continue
                try:
                    start = offset + float(segment.get("start") or 0.0)
                    end = offset + float(segment.get("end") or start)
                except (TypeError, ValueError):
                    raise FishAPIError(502) from None
                chars = list(segment_text)
                step = (end - start) / max(1, len(chars))
                for index, char in enumerate(chars):
                    characters.append(char)
                    starts.append(round(start + step * index, 6))
                    ends.append(round(start + step * (index + 1), 6))
        result_alignment = {
            "characters": characters,
            "character_start_times_seconds": starts,
            "character_end_times_seconds": ends,
        }
        return {
            "audio_base64": base64.b64encode(audio).decode("ascii"),
            "alignment": result_alignment,
            "normalized_alignment": result_alignment,
        }

    def fish_library(
        self,
        account: FishAccount,
        search: str,
        page: int,
        page_size: int,
        gender: str,
        language: str,
    ) -> dict:
        params = {
            "page_size": str(max(1, min(100, page_size))),
            "page_number": str(max(1, page + 1)),
            "sort_by": "task_count",
            "licensed": "true",
        }
        if search:
            params["title"] = search
        if gender:
            params["tag"] = gender.lower()
        if language:
            params["language"] = language
        request = urllib.request.Request(
            account.base_url + "/model?" + urllib.parse.urlencode(params),
            method="GET",
            headers={
                "Authorization": "Bearer " + account.api_key,
                "Accept": "application/json",
            },
        )
        try:
            with self.opener.open(request, timeout=FISH_TIMEOUT) as response:
                payload = json.loads(response.read(2 << 20).decode("utf-8", "replace"))
        except urllib.error.HTTPError as exc:
            raise FishAPIError(exc.code) from None
        except (urllib.error.URLError, socket.timeout, TimeoutError, OSError, ValueError):
            raise FishAPIError(0) from None
        voices = []
        for item in payload.get("items") or []:
            if not isinstance(item, dict) or not item.get("_id"):
                continue
            if item.get("type") != "tts" or item.get("state") != "trained":
                continue
            if item.get("visibility") not in ("public", "unlist"):
                continue
            # Commercial use requires an explicit upstream license grant. A
            # missing flag is not authorization, even on older public models.
            if item.get("licensed") is not True:
                continue
            languages = [str(value) for value in (item.get("languages") or [])]
            tags = [str(value) for value in (item.get("tags") or [])]
            gender_label = ""
            for tag in tags:
                if tag.lower() in ("male", "female"):
                    gender_label = tag.lower()
                    break
            voices.append(
                {
                    "voice_id": str(item["_id"]),
                    "name": str(item.get("title") or item["_id"]),
                    "description": str(item.get("description") or ""),
                    "labels": {
                        "gender": gender_label,
                        "language": ", ".join(languages),
                    },
                    "source": "fish",
                    "official": True,
                    "provider": "fish",
                    "licensed": True,
                    "preview_url": "",
                    "preview_proxied": True,
                }
            )
        return {
            "voices": voices,
            "page": page,
            "has_more": bool(payload.get("has_more")),
            "source": "fish",
            "provider": "fish",
        }

    def official_speech(
        self,
        model: str,
        voice: str,
        text: str,
        settings: dict | None = None,
        language: str | None = None,
        key: str | None = None,
        dictionary_ids: list[str] | None = None,
        effects: dict | None = None,
        order: tuple[str, ...] = (),
        key_only: bool = False,
    ) -> bytes:
        if not self.official_keys and key is None:
            raise OfficialAPIError(503)
        # A ranked pool from the caller already says where this voice may
        # speak; only an unranked call falls back to the remembered owner.
        if key is None and not order:
            key = self.official_voice_key(voice)
        if model == "eleven_multilingual_v2":
            language = None
        body: dict[str, object] = {"text": text, "model_id": model}
        if language:
            body["language_code"] = language
        official_settings = {
            name: value
            for name, value in (settings or {}).items()
            if name in OFFICIAL_ELEVENLABS_VOICE_SETTINGS
        }
        if official_settings:
            body["voice_settings"] = official_settings
        if effects:
            body["audio_effects"] = effects

        def build(chosen: str) -> urllib.request.Request:
            # Both the id and the dictionary locators name per-account
            # objects: a mirrored voice is a re-created copy with its own id,
            # and every account keeps its own dictionaries.
            upstream_voice = self.official_voice_for(chosen, voice)
            url = (
                f"{self.cfg.official.base_url}/v1/text-to-speech/"
                f"{urllib.parse.quote(upstream_voice, safe='')}?output_format="
                f"{urllib.parse.quote(OFFICIAL_ELEVENLABS_OUTPUT_FORMAT, safe='')}"
            )
            payload = dict(body)
            locators = self.official_dictionary_locators(dictionary_ids, chosen)
            if locators:
                payload["pronunciation_dictionary_locators"] = locators
            return urllib.request.Request(
                url,
                data=json.dumps(payload, separators=(",", ":")).encode(),
                method="POST",
                headers={
                    "Accept": "audio/mpeg",
                    "Content-Type": "application/json",
                    "User-Agent": USER_AGENT,
                },
            )

        try:
            audio, mime, used_key = self.official_request(
                build, self.cfg.request_timeout, MAX_AUDIO, key, key_only=key_only, order=order
            )
        except OfficialDictionaryUnknown as exc:            raise OfficialAPIError(
                404,
                generation_request=True,
                detail=f"发音词典已不存在（{exc}），请在音色工坊里重新保存一次",
            ) from None
        except OfficialDictionaryKeyMissing:
            raise OfficialAPIError(
                503,
                generation_request=True,
                detail="这个发音词典还没同步到任何账号，请把它重新保存一次再试",
            ) from None
        except OfficialAPIError as exc:
            # Every account that could serve the call answered voice_not_found.
            # If the account known to hold this voice is only resting, the
            # voice is still there; saying otherwise makes the user re-clone
            # a voice that comes back on its own in a few minutes.
            if (
                exc.status in (400, 404)
                and is_voice_not_found_detail(exc.detail)
                and self.official_voice_account_resting(voice)
            ):
                raise OfficialVoiceAccountResting() from None
            if (
                exc.status == 503
                and self.official_keys
                and not self.official_keys_available()
            ):
                # Every pooled account was refused moments ago, so this 503 is
                # the pool resting rather than ElevenLabs being down.
                raise OfficialVoiceAccountResting() from None
            if is_voice_access_denied_detail(exc.detail):
                self.mark_voice_verification(voice)
            raise OfficialAPIError(
                exc.status,
                generation_request=True,
                submit_unknown=exc.status == 0 or exc.status >= 500,
                detail=exc.detail,
            ) from None
        self.remember_official_voice_key(voice, used_key)
        self.clear_voice_verification(voice)
        if not mime.startswith("audio/"):
            raise OfficialAPIError(502, generation_request=True, submit_unknown=True)
        if not audio or len(audio) > MAX_AUDIO:
            raise OfficialAPIError(502, generation_request=True, submit_unknown=True)
        return audio

    def official_voiceprint_speech(self, voice_id: str, key: str, text: str) -> bytes:
        """One voiceprint line from exactly this account's copy of a voice.

        A check must hear the account under test, so nothing here fails over,
        maps a site id to a mirror or teaches the router which key served.
        """
        request = urllib.request.Request(
            f"{self.cfg.official.base_url}/v1/text-to-speech/"
            f"{urllib.parse.quote(voice_id, safe='')}?output_format="
            f"{urllib.parse.quote(OFFICIAL_ELEVENLABS_OUTPUT_FORMAT, safe='')}",
            data=json.dumps(
                {
                    "text": text,
                    "model_id": VOICEPRINT_MODEL,
                    "voice_settings": VOICEPRINT_SETTINGS,
                },
                separators=(",", ":"),
            ).encode(),
            method="POST",
            headers={
                "Accept": "audio/mpeg",
                "Content-Type": "application/json",
                "User-Agent": USER_AGENT,
            },
        )
        audio, mime, _ = self.official_request(
            request, self.cfg.request_timeout, MAX_AUDIO, key, key_only=True
        )
        if not mime.startswith("audio/") or not audio or len(audio) > MAX_AUDIO:
            raise OfficialAPIError(502)
        return audio

    def official_speech_stream(
        self,
        model: str,
        voice: str,
        text: str,
        settings: dict | None = None,
        language: str | None = None,
        key: str | None = None,
        dictionary_ids: list[str] | None = None,
        effects: dict | None = None,
        order: tuple[str, ...] = (),
    ) -> tuple:
        """Open the official streaming TTS endpoint without draining it.

        Same body as official_speech against the /stream variant, which
        answers chunked mp3. The key-switch loop only covers the handshake:
        urllib raises HTTPError before the first body byte, so every status
        here was decided without serving audio and another account may still
        take the call. Once this returns an open response the caller owns it —
        a mid-stream failure can only be a truncated stream, never a retried
        request.

        Returns (open response, serving key); the caller closes the response.
        """
        if not self.official_keys:
            raise OfficialAPIError(503)
        # Same rule as official_speech: a ranked pool decides where to start,
        # and only an unranked call falls back to the remembered owner.
        if key is None and not order:
            key = self.official_voice_key(voice)
        if model == "eleven_multilingual_v2":
            language = None
        body: dict[str, object] = {"text": text, "model_id": model}
        if language:
            body["language_code"] = language
        official_settings = {
            name: value
            for name, value in (settings or {}).items()
            if name in OFFICIAL_ELEVENLABS_VOICE_SETTINGS
        }
        if official_settings:
            body["voice_settings"] = official_settings
        if effects:
            body["audio_effects"] = effects

        def build(chosen: str) -> urllib.request.Request:
            # Same per-account ids as official_speech: a mirrored voice has a
            # different id on the account this call is about to use.
            upstream_voice = self.official_voice_for(chosen, voice)
            url = (
                f"{self.cfg.official.base_url}/v1/text-to-speech/"
                f"{urllib.parse.quote(upstream_voice, safe='')}/stream?output_format="
                f"{urllib.parse.quote(OFFICIAL_ELEVENLABS_OUTPUT_FORMAT, safe='')}"
            )
            payload = dict(body)
            locators = self.official_dictionary_locators(dictionary_ids, chosen)
            if locators:
                payload["pronunciation_dictionary_locators"] = locators
            return urllib.request.Request(
                url,
                data=json.dumps(payload, separators=(",", ":")).encode(),
                method="POST",
                headers={
                    "Accept": "audio/mpeg",
                    "Content-Type": "application/json",
                    "User-Agent": USER_AGENT,
                },
            )

        tried: set[str] = set()
        busy_rounds = 0
        preferred = key
        denied_detail = ""
        while True:
            chosen = self.pick_official_key(
                prefer=key, skip=frozenset(tried), order=order
            )
            key = None
            tried.add(chosen)
            try:
                attempt = build(chosen)
            except OfficialDictionaryKeyMissing:
                continue
            attempt.add_header("xi-api-key", chosen)
            try:
                response = self.official_opener.open(
                    attempt, timeout=self.cfg.request_timeout
                )
                return response, chosen
            except urllib.error.HTTPError as exc:
                status = exc.code
                detail = official_error_detail(exc)
                exc.close()
                voice_denied = is_voice_access_denied_detail(detail)
                if voice_denied:
                    denied_detail = detail
                if status in OFFICIAL_KEY_FAILURE_STATUSES and not voice_denied:
                    LOG.warning(
                        "official key %s refused the stream: status=%s",
                        self.official_key_id(chosen)[:8],
                        status,
                    )
                    self.block_official_key(chosen)
                if (
                    (status in OFFICIAL_KEY_FAILURE_STATUSES and not voice_denied)
                    or voice_denied
                    or status in OFFICIAL_KEY_SWITCH_STATUSES
                    or (status == 400 and is_voice_not_found_detail(detail))
                ):
                    if any(
                        other not in tried
                        for other in self.official_keys_available()
                    ):
                        continue
                if status in OFFICIAL_KEY_BUSY_STATUSES:
                    if any(
                        other not in tried
                        for other in self.official_keys_available()
                    ):
                        continue
                    if busy_rounds < 1:
                        busy_rounds += 1
                        LOG.info(
                            "official upstream busy (429); retrying after %.1fs",
                            OFFICIAL_BUSY_RETRY_DELAY,
                        )
                        time.sleep(OFFICIAL_BUSY_RETRY_DELAY)
                        tried.clear()
                        key = preferred
                        continue
                if denied_detail:
                    # Every account was tried; the reason the owner account
                    # gave (needs verification) explains this better than the
                    # voice_not_found the other accounts answered with.
                    raise OfficialAPIError(401, detail=denied_detail) from None
                raise OfficialAPIError(status, detail=detail) from None
            except (urllib.error.URLError, socket.timeout, TimeoutError):
                raise OfficialAPIError() from None

    def official_speech_with_timestamps(
        self,
        model: str,
        voice: str,
        text: str,
        output_format: str = OFFICIAL_ELEVENLABS_OUTPUT_FORMAT,
        settings: dict | None = None,
        language: str | None = None,
        key: str | None = None,
        dictionary_ids: list[str] | None = None,
        effects: dict | None = None,
        order: tuple[str, ...] = (),
    ) -> tuple[dict, str]:
        """Call ElevenLabs /v1/text-to-speech/{voice}/with-timestamps."""
        if not self.official_keys:
            raise OfficialAPIError(503)
        if key is None and not order:
            key = self.official_voice_key(voice)
        if model == "eleven_multilingual_v2":
            language = None
        body: dict[str, object] = {"text": text, "model_id": model}
        if language:
            body["language_code"] = language
        official_settings = {
            name: value
            for name, value in (settings or {}).items()
            if name in OFFICIAL_ELEVENLABS_VOICE_SETTINGS
        }
        if official_settings:
            body["voice_settings"] = official_settings
        if effects:
            body["audio_effects"] = effects

        def build(chosen: str) -> urllib.request.Request:
            upstream_voice = self.official_voice_for(chosen, voice)
            url = (
                f"{self.cfg.official.base_url}/v1/text-to-speech/"
                f"{urllib.parse.quote(upstream_voice, safe='')}/with-timestamps?output_format="
                f"{urllib.parse.quote(output_format or OFFICIAL_ELEVENLABS_OUTPUT_FORMAT, safe='')}"
            )
            payload = dict(body)
            locators = self.official_dictionary_locators(dictionary_ids, chosen)
            if locators:
                payload["pronunciation_dictionary_locators"] = locators
            return urllib.request.Request(
                url,
                data=json.dumps(payload, separators=(",", ":")).encode(),
                method="POST",
                headers={
                    "Accept": "application/json",
                    "Content-Type": "application/json",
                    "User-Agent": USER_AGENT,
                },
            )

        try:
            raw, mime, used_key = self.official_request(
                build, self.cfg.request_timeout, MAX_BODY * 16, key, order=order
            )
        except OfficialDictionaryUnknown as exc:
            raise OfficialAPIError(
                404,
                generation_request=True,
                detail=f"发音词典已不存在（{exc}），请在音色工坊里重新保存一次",
            ) from None
        except OfficialDictionaryKeyMissing:
            raise OfficialAPIError(
                503,
                generation_request=True,
                detail="这个发音词典还没同步到任何账号，请把它重新保存一次再试",
            ) from None
        except OfficialAPIError as exc:
            if (
                exc.status in (400, 404)
                and is_voice_not_found_detail(exc.detail)
                and self.official_voice_account_resting(voice)
            ):
                raise OfficialVoiceAccountResting() from None
            if (
                exc.status == 503
                and self.official_keys
                and not self.official_keys_available()
            ):
                raise OfficialVoiceAccountResting() from None
            if is_voice_access_denied_detail(exc.detail):
                self.mark_voice_verification(voice)
            raise OfficialAPIError(
                exc.status,
                generation_request=True,
                submit_unknown=exc.status == 0 or exc.status >= 500,
                detail=exc.detail,
            ) from None
        self.remember_official_voice_key(voice, used_key)
        self.clear_voice_verification(voice)
        try:
            parsed = json.loads(raw.decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            raise OfficialAPIError(502, generation_request=True, submit_unknown=True) from None
        if not isinstance(parsed, dict) or not parsed.get("audio_base64"):
            raise OfficialAPIError(502, generation_request=True, submit_unknown=True)
        return parsed, used_key

    def request(self, method: str, url: str, api_key: str, body: dict | None = None,
                timeout: float | None = None, *, retry_auth: bool = True) -> tuple[int, bytes]:
        data = json.dumps(body).encode() if body is not None else None
        return self.raw(
            method, url, api_key, data,
            "application/json" if data is not None else None,
            timeout,
            retry_auth=retry_auth,
        )

    def raw(
        self,
        method: str,
        url: str,
        api_key: str,
        body: bytes | None = None,
        content_type: str | None = None,
        timeout: float | None = None,
        *,
        retry_auth: bool = True,
    ) -> tuple[int, bytes]:
        # api.vibi.pro sometimes answers a valid key with 401 "missing or invalid
        # authentication credentials" -- the exact body a keyless request gets --
        # and the next call with the same key succeeds. Only an idempotent GET is
        # replayed; a paid submission must never be sent twice.
        retryable = retry_auth and method == "GET"
        deadline = None
        if retryable:
            # Anchored before the first attempt so a replay cannot run past the
            # caller's timeout. Nothing else reads the clock: a submission is
            # never replayed, so it must not spend budget on arithmetic either.
            budget = timeout if timeout is not None else self.cfg.request_timeout
            deadline = time.monotonic() + budget
        status, payload = self._raw_once(method, url, api_key, body, content_type, timeout)
        if deadline is not None and status == 401:
            time.sleep(min(AUTH_RETRY_DELAY, max(0.0, deadline - time.monotonic())))
            remaining = deadline - time.monotonic()
            if remaining > 0:
                status, payload = self._raw_once(
                    method, url, api_key, body, content_type, remaining
                )
        return status, payload

    def _raw_once(
        self,
        method: str,
        url: str,
        api_key: str,
        body: bytes | None = None,
        content_type: str | None = None,
        timeout: float | None = None,
    ) -> tuple[int, bytes]:
        req = urllib.request.Request(url, data=body, method=method)
        req.add_header("xi-api-key", api_key)
        req.add_header("Accept", "application/json")
        req.add_header("User-Agent", USER_AGENT)
        if body is not None and content_type:
            req.add_header("Content-Type", content_type)
        try:
            # Supplier credentials must never follow an upstream redirect.
            opener = self.official_opener if urllib.parse.urlsplit(url).hostname == "api.genvoice.pro" else self.opener
            with opener.open(req, timeout=timeout or self.cfg.request_timeout) as resp:
                payload = resp.read(MAX_UPSTREAM_JSON + 1)
                if len(payload) > MAX_UPSTREAM_JSON:
                    raise RuntimeError("upstream JSON response exceeds the adapter limit")
                return resp.status, payload
        except urllib.error.HTTPError as exc:
            return exc.code, exc.read(MAX_BODY)
        except (urllib.error.URLError, socket.timeout) as exc:
            raise RuntimeError(str(exc)) from exc

    def speech_request_timeout(self, deadline: float | None) -> float:
        if deadline is None:
            return self.cfg.request_timeout
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("speech recovery budget exhausted")
        return min(self.cfg.request_timeout, remaining)

    def submit(self, target: Upstream, provider: str, model: str, voice: str, text: str, settings: dict | None = None, language: str | None = None, *, deadline: float | None = None) -> str:
        url = f"{target.base_url}/v1/text-to-speech/{urllib.parse.quote(voice)}"
        body = {
            "text": text,
            "model_id": model,
            "provider": provider,
            "language_code": language or self.cfg.language,
        }
        # voice_settings are an ElevenLabs concept; MiniMax uses speed/pitch/vol
        # and rejects the ElevenLabs keys, so only forward what each provider
        # understands.
        if settings:
            if provider == "elevenlabs":
                body["voice_settings"] = snap_v3_stability(model, settings)
            else:
                allowed = (
                    CAPCUT_SETTINGS if provider == "capcut" else MINIMAX_SETTINGS
                )
                tuning = {key: settings[key] for key in allowed if key in settings}
                if tuning:
                    body["voice_settings"] = tuning
        timeout = self.speech_request_timeout(deadline)
        try:
            status, payload = self.request("POST", url, target.api_key, body, timeout=timeout)
        except (RuntimeError, ValueError, OSError, HTTPException) as exc:
            transport_error = exc.__cause__ or exc
            if isinstance(transport_error, urllib.error.URLError):
                transport_error = transport_error.reason
            if isinstance(transport_error, (socket.gaierror, ConnectionRefusedError)):
                raise SubmitNotSent("upstream connection was not established") from exc
            raise SpeechResultUnknown() from exc
        if status != 202:
            # These are explicit request rejections, not a timeout/conflict or
            # server error that could have happened after accepting the task.
            if status in (400, 401, 402, 403, 404, 405, 413, 415, 422, 429):
                raise SubmitRejected(status, payload)
            raise SpeechResultUnknown()
        try:
            task = json.loads(payload or b"{}")
            task_id = task.get("id") if isinstance(task, dict) else None
            if not isinstance(task_id, str) or not task_id.strip():
                raise ValueError("submit response lacks a task id")
        except (ValueError, UnicodeDecodeError) as exc:
            raise SpeechResultUnknown() from exc
        return task_id

    def poll(self, target: Upstream, task_id: str, *, deadline: float | None = None) -> tuple[str, int]:
        url = f"{target.base_url}/v1/history/{urllib.parse.quote(task_id)}"
        if deadline is None:
            deadline = time.monotonic() + self.cfg.poll_timeout
        interval = self.cfg.poll_interval
        while True:
            timeout = self.speech_request_timeout(deadline)
            status, payload = self.request("GET", url, target.api_key, timeout=timeout)
            if status != 200:
                raise RuntimeError(f"status {status}: {trim(payload)}")
            task = json.loads(payload or b"{}")
            if not isinstance(task, dict):
                raise ValueError("unexpected task payload")
            state = task.get("status")
            if state == "completed":
                result = task.get("result")
                audio_url = result.get("audio_url") if isinstance(result, dict) else None
                if not isinstance(audio_url, str) or not audio_url:
                    raise RuntimeError("completed without audio_url")
                try:
                    credits = int(task.get("credits_deducted") or 0)
                except (TypeError, ValueError, OverflowError) as exc:
                    raise ValueError("invalid task credits") from exc
                return audio_url, credits
            if state in ("failed", "cancelled", "canceled"):
                detail_error = task.get("detail_error")
                if not isinstance(detail_error, str) or not detail_error.strip():
                    detail_error = task.get("error")
                if not isinstance(detail_error, str) or not detail_error.strip():
                    detail_error = "unknown error"
                credits = task.get("credits_deducted")
                raise TaskFailed(
                    detail_error.strip(),
                    retry_safe=(state == "failed" and type(credits) in (int, float) and credits == 0),
                )
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError("speech recovery budget exhausted")
            time.sleep(min(interval, remaining))
            interval = min(interval * 1.5, 2.0)

    def audio(self, audio_url: str, *, deadline: float | None = None) -> bytes:
        req = urllib.request.Request(audio_url)
        req.add_header("User-Agent", USER_AGENT)
        with self.opener.open(req, timeout=self.speech_request_timeout(deadline)) as resp:
            content_type = resp.headers.get("Content-Type", "")
            if not content_type.startswith("audio/"):
                raise RuntimeError(f"unexpected content type {content_type!r}")
            data = resp.read(MAX_AUDIO + 1)
        if len(data) > MAX_AUDIO:
            raise RuntimeError("synchronous audio exceeds 32 MiB; use an asynchronous voice job")
        if not data:
            raise RuntimeError("empty audio body")
        return data

    def fetch_file(self, url: str, max_bytes: int = MAX_RESULT_FILE) -> tuple[str, bytes]:
        """Download a result file (audio, video or subtitle) verbatim."""
        req = urllib.request.Request(url)
        req.add_header("User-Agent", USER_AGENT)
        with self.opener.open(
            req, timeout=max(self.cfg.request_timeout, 60)
        ) as resp:
            content_type = resp.headers.get("Content-Type", "application/octet-stream")
            data = resp.read(max_bytes + 1)
        if len(data) > max_bytes:
            raise RuntimeError("result file exceeds the adapter limit")
        if not data:
            raise RuntimeError("empty result body")
        return content_type, data


def trim(payload: bytes) -> str:
    text = (payload or b"").decode("utf-8", "replace").strip()
    return text[:300] + "…" if len(text) > 300 else text


def redact(url: str) -> str:
    parsed = urllib.parse.urlsplit(url)
    if parsed.username:
        host = parsed.hostname or ""
        port = f":{parsed.port}" if parsed.port else ""
        return f"{parsed.scheme}://***@{host}{port}"
    return url


class Server:
    def __init__(self, cfg: Config):
        self.cfg = cfg
        self.client = Client(cfg)
        # Fish Audio (语音-官方 while the ElevenLabs pool is empty): the voice
        # id → {account, Fish reference id} map, how often each voice has been
        # used, and when an account or a clone last failed.
        self.fish_lock = threading.Lock()
        self.fish_failures: dict[str, float] = {}
        # A voice with no kept take stays that way until it is restored, so a
        # missing sample is remembered apart from a clone that failed upstream:
        # only the latter is a retryable upstream fault.
        self.fish_missing: dict[str, float] = {}
        self.fish_account_failures: dict[str, float] = {}
        self.fish_usage = self._load_fish_usage()
        self.fish_clones = self._load_fish_clones()
        self.fish_preview_cache: dict[tuple[str, str, str], tuple[float, bytes]] = {}
        self.fish_preview_lock = threading.Lock()
        self.fish_account_slots = {
            account.account_id: threading.BoundedSemaphore(
                cfg.fish_account_concurrency
            )
            for account in cfg.fish_accounts
        }
        self.slots = threading.BoundedSemaphore(cfg.max_in_flight)
        self.health_lock = threading.Lock()
        self.health_at = 0.0
        self.health_ok = False
        self.health_detail = ""
        # The deep probe reports the account path real traffic uses; the Vibi
        # primary only serves the 第三方 group, so its outages are not user
        # outages. Both caches stay separate so one probe cannot overwrite the
        # other's verdict.
        self.official_health_at = 0.0
        self.official_health_ok = False
        self.official_health_detail = ""
        self.voice_lock = threading.Lock()
        self.voice_at = 0.0
        self.voice_cache: list[dict] = []
        self.voice_error = ""
        self.library_lock = threading.Lock()
        self.library_cache: dict[str, tuple[float, dict]] = {}
        self.official_models_lock = threading.Lock()
        self.official_models_at = 0.0
        self.official_models_error_at = 0.0
        self.official_models_cache: frozenset[str] = frozenset()
        self.official_effects_lock = threading.Lock()
        self.official_effects_at = 0.0
        self.official_effects_error_at = 0.0
        self.official_effects_cache: dict = {}
        self.official_voice_lock = threading.Lock()
        self.official_voice_cache: dict[str, tuple[float, dict]] = {}
        self.official_voice_index_at = 0.0
        self.official_voice_index: dict[str, dict] = {}
        self.official_voice_detail_at = 0.0
        self.official_shared_lock = threading.Lock()
        self.official_shared_cache: dict[str, tuple[float, str, dict]] = {}
        self.official_usage_lock = threading.Lock()
        self.official_account_lock = threading.Lock()
        # Serialises the per-voice record of rebuild checks.
        self.voiceprint_lock = threading.Lock()
        # Per-key: pooled accounts each have their own balance and their own
        # failure window, so one unreadable account must not blind the others.
        self.official_accounts: dict[str, tuple[float, dict]] = {}
        self.official_account_errors: dict[str, float] = {}
        # The read-only credit report keeps its own snapshot: it is a slow
        # per-key loop and must never sit on the hot balance gate's lock.
        self.official_credit_lock = threading.Lock()
        self.official_credit_cache: dict[str, tuple[float, dict | None]] = {}
        # Failure time plus the short reason ("status 401", "transport"), so a
        # cached failure keeps explaining itself instead of becoming generic.
        self.official_credit_errors: dict[str, tuple[float, str]] = {}
        cfg.cache_dir.mkdir(parents=True, exist_ok=True)
        # A restart during an outage must not blank the picker down to the
        # compiled fallback: the last listing is what the account really had.
        self.official_voice_index = self._load_official_voice_index()
        self._load_official_mirrors()
        # The account registry, consecutive refusals per account, and the
        # voiceprint failures of copies a draining account still waits on.
        self.official_registry_lock = threading.RLock()
        self.official_registry, self.official_cancelled_teams = self._load_official_registry()
        self.official_strikes: dict[str, int] = {}
        self.official_drain_misses: dict[str, int] = {}
        self.official_sweep_lock = threading.Lock()
        self.apply_official_account_states()

    # ---- cache -----------------------------------------------------------
    def cache_path(self, key: str) -> Path:
        return self.cfg.cache_dir / key[:2] / f"{key}.mp3"

    def cache_get(self, key: str) -> bytes | None:
        path = self.cache_path(key)
        try:
            if time.time() - path.stat().st_mtime > self.cfg.cache_ttl:
                return None
            data = path.read_bytes()
        except OSError:
            return None
        return data or None

    def cache_put(self, key: str, data: bytes) -> None:
        path = self.cache_path(key)
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            tmp = path.with_suffix(".tmp")
            tmp.write_bytes(data)
            tmp.replace(path)
        except OSError as exc:
            LOG.warning("cache write failed: %s", exc)

    # ---- Fish Audio (语音-官方 while the ElevenLabs pool is empty) -------
    def _load_fish_usage(self) -> dict[str, int]:
        try:
            payload = json.loads(self.cfg.fish_usage_file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
        if not isinstance(payload, dict):
            return {}
        return {
            str(voice): int(count)
            for voice, count in payload.items()
            if isinstance(count, (int, float)) and count >= 0
        }

    def _load_fish_clones(self) -> dict[str, dict]:
        try:
            payload = json.loads(self.cfg.fish_clone_file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
        if not isinstance(payload, dict):
            return {}
        default_account = (
            self.cfg.fish_accounts[0].account_id if self.cfg.fish_accounts else ""
        )
        clones: dict[str, dict] = {}
        for key, value in payload.items():
            if isinstance(value, str) and value:
                # Plain ids predate the account pool and belong to the first key.
                clones[str(key)] = {"a": default_account, "r": value}
                continue
            if isinstance(value, dict):
                reference = value.get("r")
                if isinstance(reference, str) and reference:
                    clones[str(key)] = {
                        "a": str(value.get("a") or default_account),
                        "r": reference,
                    }
        return clones


    def _save_fish_clones(self) -> None:
        try:
            self.cfg.fish_clone_file.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.cfg.fish_clone_file.with_suffix(".tmp")
            tmp.write_text(
                json.dumps(self.fish_clones, ensure_ascii=False, sort_keys=True),
                encoding="utf-8",
            )
            tmp.replace(self.cfg.fish_clone_file)
        except OSError as exc:
            LOG.warning("fish clone map write failed: %s", exc)

    def _fish_convert_sample(self, voice: str, sample: bytes) -> bytes:
        source = ""
        try:
            with tempfile.NamedTemporaryFile(
                dir=str(self.cfg.cache_dir), suffix=".mp4", delete=False
            ) as tmp:
                tmp.write(sample)
                source = tmp.name
            converted = subprocess.run(
                [
                    "ffmpeg", "-v", "error", "-i", source, "-t", "60",
                    "-vn", "-ac", "1", "-ar", "44100", "-f", "mp3", "pipe:1",
                ],
                capture_output=True,
                timeout=120,
            )
        except (OSError, subprocess.SubprocessError) as exc:
            LOG.warning("fish sample convert failed voice=%s err=%s", voice[:32], exc)
            return b""
        finally:
            if source:
                try:
                    os.unlink(source)
                except OSError:
                    pass
        if converted.returncode != 0 or not converted.stdout:
            LOG.warning(
                "fish sample convert failed voice=%s rc=%s err=%s",
                voice[:32],
                converted.returncode,
                converted.stderr[:200].decode("utf-8", "replace"),
            )
            return b""
        return converted.stdout

    def _fish_account(self, account_id: str) -> FishAccount | None:
        for account in self.cfg.fish_accounts:
            if account.account_id == account_id:
                return account
        return None

    def _fish_account_load(self, account_id: str) -> tuple[int, int]:
        """Usage-weighted and raw clone counts for one account.

        Concurrency is what a busy voice costs, so hot voices weigh more than
        cold ones: a pool spreads its frequently used voices across keys.
        """
        weight = count = 0
        for voice, entry in self.fish_clones.items():
            if entry.get("a") != account_id:
                continue
            count += 1
            weight += self.fish_usage.get(voice, 1)
        return weight, count

    def _fish_pick_account(self, skip_account_id: str = "") -> FishAccount | None:
        now = time.time()
        live = [
            account
            for account in self.cfg.fish_accounts
            if account.account_id != skip_account_id
            and not (
                self.fish_account_failures.get(account.account_id, 0.0)
                and now - self.fish_account_failures[account.account_id]
                < FISH_CLONE_RETRY_SECONDS
            )
        ]
        pool = live or [
            account
            for account in self.cfg.fish_accounts
            if account.account_id != skip_account_id
        ]
        if not pool:
            return None
        return min(
            pool,
            key=lambda account: (
                0 if account.latency == "low" else 1,
                *self._fish_account_load(account.account_id),
                self.cfg.fish_accounts.index(account),
            ),
        )

    def _fish_pick_design_account(self) -> FishAccount | None:
        now = time.time()
        live = [
            account
            for account in self.cfg.fish_design_accounts
            if now - self.fish_account_failures.get(account.account_id, 0.0)
            >= FISH_CLONE_RETRY_SECONDS
        ]
        pool = live or list(self.cfg.fish_design_accounts)
        return pool[0] if pool else None

    def fish_drop(self, voice: str, account: FishAccount) -> None:
        """Forget a clone that this account can no longer serve."""
        bundle = self.official_clone_bundle(voice)
        canonical = bundle.name if bundle is not None else voice
        with self.fish_lock:
            entry = self.fish_clones.get(canonical) or self.fish_clones.get(voice)
            if entry and entry.get("a") == account.account_id:
                self.fish_clones.pop(canonical, None)
                self.fish_clones.pop(voice, None)
                self._save_fish_clones()
            self.fish_account_failures[account.account_id] = time.time()

    def fish_voice_available(self, voice: str) -> bool:
        """Whether the Fish-only official route can serve this voice now.

        Listing code must not call fish_reference: that path can clone a voice,
        update tags and persist state. This check only inspects existing routes
        and kept samples, so it is safe for catalog and library responses.
        """
        if not self.cfg.fish_ready:
            return False
        if voice.startswith(FISH_VOICE_PREFIX):
            return bool(voice[len(FISH_VOICE_PREFIX):])
        with self.fish_lock:
            entry = self.fish_clones.get(voice)
            if entry and self._fish_account(entry.get("a", "")) is not None:
                return True
        bundle = self.official_clone_bundle(voice)
        canonical_voice = bundle.name if bundle is not None else voice
        with self.fish_lock:
            entry = self.fish_clones.get(canonical_voice)
            if entry and self._fish_account(entry.get("a", "")) is not None:
                return True
        return bundle is not None and self.official_clone_has_sample(bundle)

    def fish_reference(
        self, voice: str, skip_account_id: str = ""
    ) -> tuple[FishAccount, str] | None:
        """The account and Fish reference id for a voice.

        Fish does not know the ElevenLabs voice ids, so a clone is created
        once from the sample under OFFICIAL_CLONE_DIR and remembered together
        with the account that made it. Restored clones can be requested by
        their current upstream id; the kept bundle resolves that back to the
        permanent site id. None means no kept sample or known Fish clone; the
        official route must fail instead of using third-party speech.
        """
        if not self.cfg.fish_ready:
            return None
        preferred = self._fish_pick_account(skip_account_id)
        if voice.startswith(FISH_VOICE_PREFIX):
            raw = voice[len(FISH_VOICE_PREFIX):]
            if not raw or preferred is None:
                return None
            return preferred, raw
        if re.fullmatch(r"[0-9a-f]{32}", voice):
            return (preferred, voice) if preferred is not None else None
        bundle = self.official_clone_bundle(voice)
        canonical_voice = bundle.name if bundle is not None else voice
        labels = self.official_clone_labels(canonical_voice, bundle)
        with self.fish_lock:
            map_key = canonical_voice if canonical_voice in self.fish_clones else voice
            entry = self.fish_clones.get(map_key)
            if entry:
                account = self._fish_account(entry.get("a", ""))
                migrate = (
                    account is not None
                    and bundle is not None
                    and (bundle / "sample.bin").is_file()
                    and preferred is not None
                    and preferred.latency == "low"
                    and account.latency != "low"
                )
                if account is not None and not migrate:
                    if "t" not in entry:
                        try:
                            metadata = self.client.fish_voice_metadata(account, entry["r"])
                            tags = fish_voice_tags(labels, metadata.get("languages"))
                            current = {
                                str(item) for item in (metadata.get("tags") or [])
                            }
                            if set(tags) != current:
                                self.client.fish_update_tags(account, entry["r"], tags)
                            entry["t"] = tags
                            self._save_fish_clones()
                        except FishAPIError as exc:
                            LOG.warning(
                                "fish voice tags failed voice=%s account=%s status=%s",
                                voice[:32],
                                account.account_id,
                                exc.status or "transport",
                            )
                    return account, entry["r"]
                # Keep a working mapping until its replacement is ready.
                if not migrate:
                    self.fish_clones.pop(map_key, None)
            now = time.time()
            for key in (canonical_voice, voice):
                missing_at = self.fish_missing.get(key)
                if missing_at is not None and now - missing_at < FISH_CLONE_RETRY_SECONDS:
                    return None
                failed_at = self.fish_failures.get(key)
                if failed_at is not None and now - failed_at < FISH_CLONE_RETRY_SECONDS:
                    raise FishAPIError(503)
            if bundle is None:
                self.fish_missing[canonical_voice] = now
                return None
            try:
                sample = (bundle / "sample.bin").read_bytes()
            except OSError:
                self.fish_missing[canonical_voice] = now
                return None
            if sample[4:8] == b"ftyp":
                # Many kept takes are .m4a or video containers. Fish clones
                # from wav/mp3/opus, so convert once before uploading. The
                # container keeps its index at the end, so ffmpeg needs a
                # real file to seek in; a pipe reads as "partial file".
                sample = self._fish_convert_sample(voice, sample)
                if not sample:
                    raise FishAPIError(502)
            account = self._fish_pick_account()
            if account is None:
                raise FishAPIError(503)
            try:
                reference_id, languages = self.client.fish_clone(
                    account, voice, sample, labels
                )
            except (FishAPIError, ValueError) as exc:
                LOG.warning(
                    "fish clone failed voice=%s account=%s err=%s",
                    voice[:32],
                    account.account_id,
                    exc,
                )
                if isinstance(exc, FishAPIError) and exc.status in (401, 403):
                    self.fish_account_failures[account.account_id] = time.time()
                self.fish_failures[canonical_voice] = time.time()
                self.fish_failures[voice] = time.time()
                if isinstance(exc, FishAPIError):
                    raise
                raise FishAPIError(502) from None
            tags = fish_voice_tags(labels, languages)
            entry = {"a": account.account_id, "r": reference_id}
            if tags:
                try:
                    self.client.fish_update_tags(account, reference_id, tags)
                    entry["t"] = tags
                except FishAPIError as exc:
                    LOG.warning(
                        "fish clone tags failed voice=%s account=%s status=%s",
                        voice[:32],
                        account.account_id,
                        exc.status or "transport",
                    )
            else:
                entry["t"] = []
            self.fish_clones[canonical_voice] = entry
            self._save_fish_clones()
        LOG.info(
            "fish clone ready voice=%s account=%s", voice[:32], account.account_id
        )
        return account, reference_id

    def fish_speak(
        self,
        voice: str,
        account: FishAccount,
        reference_id: str,
        text: str,
        lang: str | None,
        settings: dict | None = None,
        dictionaries: list[dict] | None = None,
    ) -> bytes:
        """Speak on the clone's own account, re-homing it if that key fails."""
        for attempt in (0, 1):
            slot = self.fish_account_slots.get(account.account_id)
            if slot is not None and not slot.acquire(timeout=self.cfg.queue_wait):
                raise Busy("server busy: too many pending speech requests")
            try:
                return self.client.fish_speech(
                    account, reference_id, text, lang, settings, dictionaries
                )
            except FishAPIError as exc:
                if attempt or exc.status not in (401, 402, 403, 404):
                    LOG.warning(
                        "fish speech failed model=%s voice=%s account=%s reference=%s status=%s",
                        account.model or self.cfg.fish_model,
                        voice[:64],
                        account.account_id,
                        reference_id,
                        exc.status or "transport",
                    )
                    raise
                LOG.warning(
                    "fish account cannot serve voice=%s account=%s status=%s;"
                    " cloning on another account",
                    voice[:32],
                    account.account_id,
                    exc.status,
                )
                self.fish_drop(voice, account)
                target = self.fish_reference(voice, account.account_id)
                if not target or (target[0].account_id, target[1]) == (
                    account.account_id,
                    reference_id,
                ):
                    raise
                account, reference_id = target
            finally:
                if slot is not None:
                    slot.release()
        raise FishAPIError(502)

    def fish_pronunciation_dictionaries(
        self, dictionary_ids: list[str] | None
    ) -> list[dict]:
        """Build Fish inline dictionaries from the site's saved rules."""
        ids = normalize_dictionary_ids(dictionary_ids)
        if not ids:
            return []
        if not NEWAPI_DB_PATH:
            raise OfficialDictionaryKeyMissing()
        dictionaries = []
        uri = "file:" + NEWAPI_DB_PATH + "?mode=ro"
        with contextlib.closing(sqlite3.connect(uri, uri=True, timeout=1.0)) as db:
            for dictionary_id in ids:
                row = db.execute(
                    "SELECT rules FROM user_pronunciation_dicts WHERE dict_id = ? LIMIT 1",
                    (dictionary_id,),
                ).fetchone()
                if row is None:
                    raise OfficialDictionaryUnknown(dictionary_id)
                try:
                    rules = json.loads(row[0] or "[]")
                except (TypeError, ValueError):
                    raise OfficialDictionaryUnknown(dictionary_id) from None
                items = []
                for rule in rules if isinstance(rules, list) else []:
                    if not isinstance(rule, dict):
                        continue
                    key = str(rule.get("string_to_replace") or "").strip()
                    if not key:
                        continue
                    kind = str(rule.get("type") or "alias").lower()
                    if kind == "phoneme":
                        value = str(rule.get("phoneme") or "").strip()
                    else:
                        kind = "alias"
                        value = str(rule.get("alias") or "").strip()
                    if not value:
                        continue
                    item = {"key": key, "value": value, "type": kind}
                    if isinstance(rule.get("case_sensitive"), bool):
                        item["case_sensitive"] = rule["case_sensitive"]
                    items.append(item)
                if items:
                    dictionaries.append({"items": items})
        return dictionaries

    def fish_remove_voice(self, voice: str) -> None:
        """Delete a Fish reference and forget its permanent site-id mapping."""
        bundle = self.official_clone_bundle(voice)
        canonical = bundle.name if bundle is not None else voice
        with self.fish_lock:
            entry = self.fish_clones.get(canonical) or self.fish_clones.get(voice)
            account = self._fish_account(entry.get("a", "")) if entry else None
            if account and entry and entry.get("r"):
                self.client.fish_delete(account, entry["r"])
            self.fish_clones.pop(canonical, None)
            self.fish_clones.pop(voice, None)
            self.fish_failures.pop(canonical, None)
            self.fish_failures.pop(voice, None)
            self.fish_missing.pop(canonical, None)
            self.fish_missing.pop(voice, None)
            self._save_fish_clones()

    def official_models(self) -> frozenset[str]:
        """The account's text-to-speech models, cached; never raises.

        A stalled /v1/models used to bubble out and be re-asked by every
        synthesis in the same request, 20 s each. Remember the failure for the
        same window as the voice listing and answer with the last good set
        (empty before the first success), so the caller can tell "no models"
        from "not readable" by looking at whether the set is empty.
        """
        now = time.time()
        with self.official_models_lock:
            if now - self.official_models_at < OFFICIAL_ELEVENLABS_MODEL_LIST_TTL:
                return self.official_models_cache
            if (
                self.official_models_error_at
                and now - self.official_models_error_at
                < OFFICIAL_ELEVENLABS_VOICE_ERROR_TTL
            ):
                return self.official_models_cache
        try:
            models = self.client.official_models()
        except OfficialAPIError:
            with self.official_models_lock:
                self.official_models_error_at = now
            return self.official_models_cache
        with self.official_models_lock:
            self.official_models_cache = models
            self.official_models_at = time.time()
            self.official_models_error_at = 0.0
            return self.official_models_cache

    def official_audio_effects_catalog(self) -> dict:
        """The official audio-effects catalog, cached like the model list.

        Same contract as `official_models`: a stalled upstream answers with the
        last good document (empty groups before the first success) instead of
        stalling every dropdown that opens at once.
        """
        if self.cfg.fish_ready and not self.cfg.official_keys:
            return {}
        now = time.time()
        with self.official_effects_lock:
            if now - self.official_effects_at < OFFICIAL_AUDIO_EFFECTS_TTL:
                return self.official_effects_cache
            if (
                self.official_effects_error_at
                and now - self.official_effects_error_at
                < OFFICIAL_ELEVENLABS_VOICE_ERROR_TTL
            ):
                return self.official_effects_cache
        try:
            catalog = self.client.official_audio_effects_catalog()
        except OfficialAPIError:
            with self.official_effects_lock:
                self.official_effects_error_at = now
            return self.official_effects_cache
        with self.official_effects_lock:
            self.official_effects_cache = catalog
            self.official_effects_at = time.time()
            self.official_effects_error_at = 0.0
            return self.official_effects_cache

    def official_voice(self, voice_id: str) -> dict:
        with self.official_voice_lock:
            cached = self.official_voice_cache.get(voice_id)
            if cached and cached[0] > time.time():
                return cached[1]
        voice = self.client.official_voice(voice_id)
        with self.official_voice_lock:
            self.official_voice_cache[voice_id] = (
                time.time() + OFFICIAL_ELEVENLABS_VOICE_TTL,
                voice,
            )
        return voice

    def official_voices_fetch(
        self,
        voice_ids: list[str],
        workers: int = 4,
        deadline: float = OFFICIAL_VOICE_SWEEP_DEADLINE,
    ) -> tuple[list[tuple[str, dict | None, int | None]], bool]:
        """Fetch several voice details at once, capped at `workers` in flight.

        Only used by the catalog, which needs details the account listing omits.
        A failure is reported per id instead of aborting the batch: one deleted
        voice must not blank the whole picker.

        The whole sweep is capped at `deadline` seconds. An upstream that stops
        answering mid-batch used to leave the workers blocked on their own
        socket timeouts for minutes, and the catalog call went with them; the
        second return value says whether the sweep ran out of time so the
        caller can skip it for a while.
        """
        results: list[tuple[str, dict | None, int | None]] = []
        lock = threading.Lock()
        queue = list(voice_ids)
        stop = time.monotonic() + deadline
        truncated = False

        def worker() -> None:
            while True:
                with lock:
                    if not queue or time.monotonic() >= stop:
                        return
                    voice_id = queue.pop(0)
                try:
                    voice = self.official_voice(voice_id)
                except OfficialAPIError as exc:
                    with lock:
                        results.append((voice_id, None, exc.status))
                    continue
                with lock:
                    results.append((voice_id, voice, None))

        # Leftover workers are daemons: they finish their one request, drop the
        # answer (the queue is empty by then) and exit.
        threads = [
            threading.Thread(target=worker, daemon=True)
            for _ in range(min(workers, len(voice_ids)) or 0)
        ]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(max(0.0, stop - time.monotonic()))
        with lock:
            truncated = bool(queue) or any(thread.is_alive() for thread in threads)
        return results, truncated

    def _official_voice_index_path(self) -> Path:
        return self.cfg.cache_dir / OFFICIAL_VOICE_INDEX_FILE

    def _official_mirror_path(self) -> Path:
        return self.cfg.cache_dir / OFFICIAL_MIRROR_FILE

    def _load_official_mirrors(self) -> None:
        """Restore the site-id to per-account-id map.

        Unlike the listing this never expires: a copy exists upstream until it
        is deleted, and forgetting the map would only make the site id 404 on
        the account that holds the copy.
        """
        try:
            raw = json.loads(self._official_mirror_path().read_text("utf-8"))
        except (OSError, ValueError):
            return
        self.client.restore_official_mirrors(raw.get("mirrors") if isinstance(raw, dict) else None)
        for voice_id, mirrors in self.client.official_mirror_snapshot().items():
            for key_id in mirrors:
                self.client.remember_official_voice_holder_id(voice_id, key_id)

    def _store_official_mirrors(self) -> None:
        path = self._official_mirror_path()
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            tmp = path.with_suffix(".tmp")
            tmp.write_text(
                json.dumps(
                    {"saved_at": time.time(), "mirrors": self.client.official_mirror_snapshot()},
                    separators=(",", ":"),
                ),
                "utf-8",
            )
            tmp.replace(path)
        except OSError as exc:
            LOG.warning("official mirror cache write failed: %s", exc)

    def _load_official_voice_index(self) -> dict[str, dict]:
        """Restore the last account listing, ignoring anything stale.

        Voices the account has since deleted simply fail at synthesis and are
        dropped from the next good listing, which is the same behaviour as a
        listing that has not refreshed yet.
        """
        try:
            raw = json.loads(self._official_voice_index_path().read_text("utf-8"))
        except (OSError, ValueError):
            return {}
        saved_at = raw.get("saved_at") if isinstance(raw, dict) else None
        voices = raw.get("voices") if isinstance(raw, dict) else None
        if not isinstance(saved_at, (int, float)) or not isinstance(voices, dict):
            return {}
        if time.time() - saved_at > OFFICIAL_VOICE_INDEX_MAX_AGE:
            return {}
        # The holder map ages with the listing it came from: after a restart it
        # still says which account may speak each voice without spending a
        # request on a listing nobody asked for.
        self.client.restore_official_voice_holders(
            raw.get("holders") if isinstance(raw, dict) else None
        )
        return {
            voice_id: voice
            for voice_id, voice in voices.items()
            if isinstance(voice_id, str) and isinstance(voice, dict)
        }

    def _store_official_voice_index(self, index: dict[str, dict]) -> None:
        path = self._official_voice_index_path()
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            tmp = path.with_suffix(".tmp")
            tmp.write_text(
                json.dumps(
                    {
                        "saved_at": time.time(),
                        "voices": index,
                        "holders": self.client.official_voice_holder_snapshot(),
                    },
                    separators=(",", ":"),
                ),
                "utf-8",
            )
            tmp.replace(path)
        except OSError as exc:
            LOG.warning("official voice cache write failed: %s", exc)

    def official_voice_map(self) -> tuple[dict[str, dict], int | None]:
        """Return the account's whole voice list in one upstream call.

        The catalog and the library both need several official voices at once;
        fetching them one by one would turn a page view into 20+ requests.
        """
        now = time.time()
        with self.official_voice_lock:
            if self.official_voice_index_at > now:
                return self.official_voice_index, None
        try:
            index = self.client.official_voice_list()
        except OfficialAPIError as exc:
            # Do not pay the upstream timeout on every request while the
            # listing is down. A previously cached listing beats an empty one.
            with self.official_voice_lock:
                self.official_voice_index_at = (
                    now + OFFICIAL_ELEVENLABS_VOICE_ERROR_TTL
                )
                if self.official_voice_index:
                    return dict(self.official_voice_index), exc.status
            return {}, exc.status
        with self.official_voice_lock:
            self.official_voice_index = index
            self.official_voice_index_at = now + OFFICIAL_ELEVENLABS_VOICE_TTL
        self._store_official_voice_index(index)
        return index, None

    def official_voice_state(self, voice_id: str) -> str:
        """Is this id an official-account voice? official / not_official / unknown.

        The three-way answer exists because the two wrong answers cost
        different things. Saying "not official" about a real official voice
        makes the official group reject a request it could serve; saying
        "official" about a Vibi voice lets the third-party group bill an
        official voice at the cheaper rate. So a failed account listing must
        not be read as "not in the account": it is `unknown`, and callers
        decide (the official route lets the upstream answer, the third-party
        route keeps its current strictness).

        The env allowlist is the fast path; voices created later through Voice
        Design only exist in the cached account listing.
        """
        if not self.cfg.official_keys:
            return "official" if voice_id in self.cfg.official_voice_ids else "not_official"
        index, _error = self.official_voice_map()
        if index:
            # A listing beats everything else for ids it contains: it also
            # settles ids the env allowlist still carries from a voice that
            # has since been deleted. But this account's GET /v1/voices returns
            # only 25 of the library voices it can actually synthesize
            # (Rachel, Domi, Aria, Emily, ... are missing while every one of
            # them returns audio). A documented official id must therefore not
            # be read as "not official" just because the listing omits it —
            # that is what rejected every official-doc client with a 400.
            if voice_id in index or voice_id in OFFICIAL_LIBRARY_VOICE_IDS:
                return "official"
            return "not_official"
        if voice_id in self.cfg.official_voice_ids:
            # Listing unavailable: the allowlist is derived from the account,
            # so it is still a usable answer for those ids.
            return "official"
        # Ask about this one id instead of guessing; a 404 is a real answer,
        # any other failure stays unknown.
        if self.official_voice_probe(voice_id):
            return "official"
        return "unknown"

    def official_shared_voice_state(self, voice_id: str) -> tuple[str, dict]:
        """Can the official route speak this id straight from the library?

        Only asked for ids the account does not hold. Answers:
        "library"    — the library has it and it bills at the normal rate;
        "commercial" — the author charges extra per character;
        "missing"    — the library has no such id (deleted, or a typo);
        "unknown"    — the library could not be read; the speech call decides.
        """
        now = time.time()
        with self.official_shared_lock:
            cached = self.official_shared_cache.get(voice_id)
            if cached and cached[0] > now:
                return cached[1], cached[2]
        try:
            voice = self.client.official_shared_voice(voice_id)
        except OfficialAPIError:
            state, info = "unknown", {}
            ttl = OFFICIAL_SHARED_VOICE_MISS_TTL
        else:
            if voice is None:
                state, info = "missing", {}
                ttl = OFFICIAL_SHARED_VOICE_MISS_TTL
            else:
                rate = _as_float(voice.get("rate"), 1.0)
                info = {
                    "voice_id": voice_id,
                    "name": str(voice.get("name") or "")[:64],
                    "rate": rate,
                    "fiat_rate": _as_float(voice.get("fiat_rate"), 0.0),
                }
                state = (
                    "library"
                    if rate <= OFFICIAL_SHARED_VOICE_MAX_RATE
                    else "commercial"
                )
                ttl = OFFICIAL_SHARED_VOICE_TTL
        with self.official_shared_lock:
            self.official_shared_cache[voice_id] = (now + ttl, state, info)
        return state, info

    def official_shared_library(
        self,
        search: str = "",
        page: int = 0,
        page_size: int = 30,
        gender: str = "",
        language: str = "",
    ) -> dict:
        """One page of the ElevenLabs community library, sellable voices only.

        A voice the author charges extra for is listed too, flagged
        ``commercial`` with the model that covers its rate: the studio switches
        to that model when one is chosen. Voices costing more than the
        commercial model pays are dropped instead of shown and then refused.
        Every voice listed here is remembered with the state that decides how
        it may be spoken, so choosing one does not cost another library lookup
        at synthesis time.
        """
        params = {
            "page_size": str(max(1, min(page_size, 100))),
            "page": str(max(0, page)),
            "sort": "trending",
        }
        if search:
            params["search"] = search
        if gender:
            params["gender"] = gender
        if language:
            params["language"] = language
        query = urllib.parse.urlencode(sorted(params.items()))
        cache_key = f"official-shared?{query}"
        now = time.time()
        with self.library_lock:
            cached = self.library_cache.get(cache_key)
        if cached and cached[0] > now:
            return cached[1]
        try:
            payload = self.client._official_json(
                "GET",
                "/v1/shared-voices?" + query,
                timeout=OFFICIAL_LIBRARY_TIMEOUT,
            )
        except OfficialAPIError as exc:
            if cached:
                return cached[1]
            raise RuntimeError(f"official library status {exc.status}") from None
        raw = payload.get("voices") if isinstance(payload, dict) else None
        if not isinstance(raw, list):
            raise RuntimeError("unexpected official library payload")
        voices = []
        speakable: dict[str, tuple[str, dict]] = {}
        for item in raw:
            if not isinstance(item, dict):
                continue
            voice_id = str(item.get("voice_id") or "")
            if not VOICE_ID_RE.fullmatch(voice_id):
                continue
            rate = _as_float(item.get("rate"), 1.0)
            if rate > OFFICIAL_COMMERCIAL_MAX_RATE:
                continue
            commercial = rate > OFFICIAL_SHARED_VOICE_MAX_RATE
            name = str(item.get("name") or voice_id)
            entry = {
                "voice_id": voice_id,
                "name": name,
                "description": str(item.get("description") or ""),
                "preview_url": str(item.get("preview_url") or ""),
                "labels": {
                    "gender": str(item.get("gender") or ""),
                    "language": str(item.get("language") or ""),
                    "accent": str(item.get("accent") or ""),
                    "age": str(item.get("age") or ""),
                    "use_case": str(item.get("use_case") or ""),
                },
                "source": "library",
                "provider": "elevenlabs",
                "official": True,
            }
            if commercial:
                entry["commercial"] = True
                entry["commercial_rate"] = rate
                entry["commercial_model"] = OFFICIAL_COMMERCIAL_MODEL
            voices.append(entry)
            state = "commercial" if commercial else "library"
            speakable[voice_id] = (
                state,
                {
                    "voice_id": voice_id,
                    "name": name[:64],
                    "rate": rate,
                    "fiat_rate": _as_float(item.get("fiat_rate"), 0.0),
                },
            )
        result = {
            "voices": voices,
            "page": page,
            "has_more": bool(payload.get("has_more")),
            "source": "shared",
        }
        with self.official_shared_lock:
            until = now + OFFICIAL_SHARED_VOICE_TTL
            for voice_id, (state, info) in speakable.items():
                self.official_shared_cache[voice_id] = (until, state, info)
        with self.library_lock:
            if len(self.library_cache) >= LIBRARY_CACHE_MAX:
                oldest = min(
                    self.library_cache, key=lambda key: self.library_cache[key][0]
                )
                self.library_cache.pop(oldest, None)
            self.library_cache[cache_key] = (now + LIBRARY_CACHE_TTL, result)
        return result

    def official_voice_probe(self, voice_id: str) -> bool:
        """One-id existence check used only when the account listing failed."""
        if not VOICE_ID_RE.fullmatch(voice_id or ""):
            return False
        try:
            self.official_voice(voice_id)
        except OfficialAPIError:
            return False
        return True

    def is_official_voice(self, voice_id: str) -> bool:
        """True only when the id is positively known to be official."""
        return self.official_voice_state(voice_id) == "official"

    def official_only_voice(self, voice_id: str) -> bool:
        """True for account voices that do not exist on Vibi.

        The premade ids are mirrored by Vibi, so plain text can use the
        cheaper third-party path. Voice Design creations and professional
        voices exist only in the official account and must always go direct.
        """
        if voice_id in self.cfg.official_voice_ids:
            return False
        return self.official_voice_state(voice_id) == "official"

    @staticmethod
    def official_voice_item(voice: dict, source: str) -> dict:
        voice_id = str(voice.get("voice_id") or "")
        labels = voice.get("labels")
        raw_name = str(voice.get("name") or voice_id)
        base_name = official_base_name(raw_name)
        display_name = official_display_name(voice) or raw_name
        return {
            "voice_id": voice_id,
            "name": display_name,
            "description": str(voice.get("description") or ""),
            "preview_url": str(voice.get("preview_url") or ""),
            "labels": labels if isinstance(labels, dict) else {},
            "aliases": [raw_name, base_name] if display_name != raw_name else [],
            "provider": "elevenlabs",
            "source": source,
            "status": "ready",
            "official": True,
            "category": str(voice.get("category") or ""),
        }

    @staticmethod
    def official_voice_revision(voice: dict) -> str:
        sharing = voice.get("sharing")
        sharing_revision = {}
        if isinstance(sharing, dict):
            sharing_revision = {
                key: sharing.get(key)
                for key in ("date_unix", "disable_at_unix", "status")
            }
        fine_tuning = voice.get("fine_tuning")
        fine_tuning_revision = (
            fine_tuning.get("state") if isinstance(fine_tuning, dict) else None
        )
        revision = {
            "voice_id": voice.get("voice_id"),
            "created_at_unix": voice.get("created_at_unix"),
            "is_legacy": voice.get("is_legacy"),
            "preview_url": voice.get("preview_url"),
            "settings": voice.get("settings"),
            "verified_languages": voice.get("verified_languages"),
            "fine_tuning_state": fine_tuning_revision,
            "sharing": sharing_revision,
        }
        serialized = json.dumps(revision, sort_keys=True, separators=(",", ":"))
        return hashlib.sha256(serialized.encode()).hexdigest()

    def _official_cache_key(
        self,
        model: str,
        voice_id: str,
        text: str,
        settings: dict,
        language: str | None,
        voice_revision: str,
        dictionary_fingerprint: str = "",
        effects_json: str = "",
    ) -> str:
        components = [
            "official-elevenlabs",
            self.cfg.official.base_url,
            self.cfg.official_key_fingerprint,
            self.cfg.official_cache_revision,
            voice_revision,
            OFFICIAL_ELEVENLABS_OUTPUT_FORMAT,
            model,
            voice_id,
            language or "",
            text,
            json.dumps(settings, sort_keys=True, separators=(",", ":")),
            dictionary_fingerprint,
            # Effects change the rendered audio, so they must split the cache.
            effects_json,
        ]
        return hashlib.sha256("\x00".join(components).encode()).hexdigest()

    def _official_library_result(
        self, source: str, result: dict, search: str = ""
    ) -> dict:
        if source not in ("default", "shared") or not self.cfg.official_keys:
            return result
        official_index, official_error = self.official_voice_map()
        voices = []
        for item in result["voices"]:
            voice_id = str(item.get("voice_id") or "")
            if voice_id in self.cfg.official_voice_ids or voice_id in official_index:
                voice = official_index.get(voice_id)
                if voice is not None:
                    item = self.official_voice_item(voice, "library")
                else:
                    # The allowlist is derived from the account, so the voice
                    # still synthesizes officially even when the listing is
                    # unavailable. Keep it selectable instead of hiding it.
                    item = {**item, "provider": "elevenlabs", "official": True}
            voices.append(item)
        if source == "default":
            # The Vibi mirror only has the premade voices. Voice Design
            # creations and professional voices exist only in the official
            # account, so merge them into the default library the studio's
            # official tab reads.
            known = {str(item.get("voice_id") or "") for item in voices}
            copy_ids = self.client.official_mirror_ids()
            needle = (search or "").strip().lower()
            for voice_id, voice in official_index.items():
                if (
                    voice_id in known
                    or voice_id in copy_ids
                    or voice.get("category") == "cloned"
                ):
                    continue
                if needle:
                    haystack = (
                        f"{voice.get('name') or ''} "
                        f"{voice.get('description') or ''}"
                    ).lower()
                    if needle not in haystack:
                        continue
                voices.append(self.official_voice_item(voice, "library"))
        response = {**result, "voices": voices}
        if official_error is not None:
            response["official_error"] = official_error
        return response

    # ---- upstream --------------------------------------------------------
    def health(self) -> tuple[bool, str]:
        with self.health_lock:
            ttl = HEALTH_CACHE_SECONDS if self.health_ok else HEALTH_FAILURE_CACHE_SECONDS
            if time.time() - self.health_at < ttl:
                return self.health_ok, self.health_detail
            deadline = time.monotonic() + HEALTH_BUDGET_SECONDS
            status = 0
            detail = ""
            for attempt in range(HEALTH_ATTEMPTS):
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                try:
                    # retry_auth=False: this loop is itself the retry, and the
                    # read path must not stack a second one on top of it.
                    status, _ = self.client.request(
                        "GET",
                        f"{self.cfg.primary.base_url}/v1/auth/me",
                        self.cfg.primary.api_key,
                        timeout=min(self.cfg.request_timeout, remaining),
                        retry_auth=False,
                    )
                    detail = "" if status == 200 else f"status {status}"
                except RuntimeError as exc:
                    status, detail = 0, str(exc)
                if status == 200:
                    break
                if attempt + 1 < HEALTH_ATTEMPTS:
                    pause = min(AUTH_RETRY_DELAY, deadline - time.monotonic())
                    if pause > 0:
                        time.sleep(pause)
            self.health_ok = status == 200
            self.health_detail = detail
            self.health_at = time.time()
            return self.health_ok, self.health_detail

    def official_health(self) -> tuple[bool, str]:
        """Probe the path real traffic uses: the official account read.

        The Vibi primary only backs the 第三方 group, so probing it raised an
        outage users never saw (2026-11-20: Vibi unreadable for hours while
        every paid synthesis went through the official account).

        One key is enough to say whether the official side answers. A refused
        key moves to the next before the verdict: one resting account is not an
        outage. Reads only — a probe never generates audio and never charges.
        """
        if not self.cfg.official_keys:
            if not self.cfg.fish_ready:
                return False, "official key pool is empty"
            with self.fish_lock:
                entries = [
                    (self._fish_account(entry.get("a", "")), entry.get("r"))
                    for entry in self.fish_clones.values()
                    if entry.get("r")
                ]
            detail = ""
            for account, reference_id in entries:
                if account is None:
                    continue
                try:
                    self.client.fish_voice_metadata(account, reference_id)
                    return True, ""
                except FishAPIError as exc:
                    detail = f"status {exc.status}" if exc.status else "transport"
            if entries:
                return False, detail or "fish voice unreadable"
            return True, ""
        available = self.client.official_keys_available()
        if not available:
            return False, "no official key available"
        detail = ""
        for key in available[:2]:
            try:
                payload = self.client.official_user(key=key)
            except OfficialAPIError as exc:
                detail = f"status {exc.status}" if exc.status else "transport"
                continue
            subscription = payload.get("subscription")
            if isinstance(subscription, dict) and subscription.get("character_limit") is not None:
                return True, ""
            detail = "no subscription in account response"
        return False, detail or "official account unreadable"

    def official_health_cached(self) -> tuple[bool, str]:
        with self.health_lock:
            if self.official_health_at and time.time() - self.official_health_at < (
                HEALTH_CACHE_SECONDS if self.official_health_ok else HEALTH_FAILURE_CACHE_SECONDS
            ):
                return self.official_health_ok, self.official_health_detail
            ok, detail = self.official_health()
            self.official_health_ok = ok
            self.official_health_detail = detail
            self.official_health_at = time.time()
            return ok, detail

    # ---- cloned voices ---------------------------------------------------
    def cloned_voices(self, force: bool = False) -> tuple[list[dict], str]:
        """Combine both accounts, retaining the last good list independently."""
        with self.voice_lock:
            if not force and time.time() - self.voice_at < 15:
                return self.voice_cache, self.voice_error
            previous = getattr(self, "supplier_voice_cache", {}).copy()
        targets = [(self.cfg.primary, "")]
        if self.cfg.genvoice.configured:
            targets.append((self.cfg.genvoice, GENVOICE_VOICE_PREFIX))
        errors = []
        for target, prefix in targets:
            try:
                status, payload = self.client.request(
                    "GET", f"{target.base_url}/v1/minimax/voices/", target.api_key,
                    timeout=VOICE_LIST_TIMEOUT,
                )
                if status != 200:
                    raise RuntimeError(f"status {status}")
                result = json.loads(payload or b"{}")
                raw = result.get("voices") if isinstance(result, dict) else None
                if not isinstance(raw, list):
                    raise ValueError("unexpected cloned voice list")
                voices = []
                for item in raw:
                    if not isinstance(item, dict) or not item.get("id"):
                        continue
                    if prefix:
                        _, tagged = tag_supplier_response(200, json.dumps(item).encode(), prefix, ("id",))
                        item = json.loads(tagged)
                        if not supplier_id(item["id"], prefix):
                            continue
                    voices.append(item)
                previous[prefix] = voices
            except (RuntimeError, ValueError) as exc:
                errors.append(f"{target.base_url}: {exc}")
        with self.voice_lock:
            self.supplier_voice_cache = previous
            self.voice_cache = [voice for _, prefix in targets for voice in previous.get(prefix, [])]
            self.voice_error = "; ".join(errors)
            self.voice_at = time.time()
            return self.voice_cache, self.voice_error

    def voice_profile(self, voice_id: str) -> dict | None:
        if "-" not in voice_id:
            return None
        voices, _ = self.cloned_voices()
        for item in voices:
            if str(item.get("id")) == voice_id:
                return item
        return None

    def invalidate_voices(self) -> None:
        with self.voice_lock:
            self.voice_at = 0.0

    # ---- official monthly budget ----------------------------------------
    def _official_usage(self) -> dict:
        """Read this month's official character usage from the local file."""
        month = time.strftime("%Y-%m", time.gmtime())
        path = self.cfg.official_usage_file
        if not path:
            return {"month": month, "chars": 0}
        try:
            with open(path, encoding="utf-8") as stream:
                data = json.load(stream)
        except FileNotFoundError:
            return {"month": month, "chars": 0}
        except (OSError, ValueError) as exc:
            LOG.warning("official usage file unreadable: %s", exc)
            return {"month": month, "chars": 0}
        if not isinstance(data, dict) or data.get("month") != month:
            return {"month": month, "chars": 0}
        try:
            chars = int(data.get("chars") or 0)
        except (TypeError, ValueError):
            chars = 0
        return {"month": month, "chars": max(0, chars)}

    def _official_write_usage(self, usage: dict) -> None:
        path = self.cfg.official_usage_file
        if not path:
            return
        directory = os.path.dirname(path)
        if directory:
            os.makedirs(directory, exist_ok=True)
        temporary = path + ".tmp"
        with open(temporary, "w", encoding="utf-8") as stream:
            json.dump(usage, stream, separators=(",", ":"))
        os.replace(temporary, path)

    def official_account(self, key: str | None = None) -> dict | None:
        """Read one account's real credit usage, cached briefly."""
        if key is None and not self.cfg.official_keys:
            return None
        if key is not None and not self.client.official_key_available(key):
            # A key that is resting must not be probed with another key's
            # header and have the answer cached under its own name.
            return None
        try:
            key = key or self.client.pick_official_key()
        except OfficialAPIError:
            return None
        account_id = self.client.official_key_id(key)
        now = time.time()
        with self.official_account_lock:
            cached = self.official_accounts.get(account_id)
            if cached and now - cached[0] < OFFICIAL_ACCOUNT_TTL:
                return dict(cached[1])
            error_at = self.official_account_errors.get(account_id, 0.0)
            if error_at and now - error_at < OFFICIAL_ACCOUNT_ERROR_TTL:
                return None
        try:
            payload = self.client.official_user(key=key)
        except OfficialAPIError as exc:
            LOG.warning(
                "official account %s usage unavailable: status=%s",
                account_id[:8],
                exc.status or "transport",
            )
            with self.official_account_lock:
                self.official_account_errors[account_id] = now
            return None
        subscription = (
            payload.get("subscription") if isinstance(payload, dict) else None
        )
        if not isinstance(subscription, dict):
            return None
        try:
            used = int(subscription.get("character_count") or 0)
            limit = int(subscription.get("character_limit") or 0)
        except (TypeError, ValueError):
            return None
        account = {"used": max(0, used), "limit": max(0, limit)}
        with self.official_account_lock:
            self.official_accounts[account_id] = (now, account)
            self.official_account_errors.pop(account_id, None)
        return dict(account)

    def official_credit_report(self) -> dict:
        """Read every pooled account's character credits, for the admin panel.

        Each key is read with key_only=True: official_account() lets the
        request fail over, so a balance could be cached, and then displayed,
        under the wrong account. Accounts are read one by one because they
        share nothing but the site, and one unreadable account must not hide
        the others.

        This is read-only in intent but not free of side effects: a refused
        key rests for OFFICIAL_KEY_BLOCK_TTL and a transport failure counts
        toward the read breaker, exactly as official_health() already does.
        That is why callers poll no faster than a minute and failures are
        cached for the same window as in official_account().
        """
        if self.cfg.fish_ready and not self.cfg.official_keys:
            return self.official_account_report()
        now = time.time()
        available = set(self.client.official_keys_available())
        accounts = []
        for key in self.cfg.official_keys:
            key_id = self.client.official_key_id(key)
            entry = {
                "key_id": key_id[:8],
                "available": key in available,
                "resting": key not in available,
                "error": "",
                "used": None,
                "limit": None,
                "remaining": None,
                "reset_unix": 0,
            }
            if key not in available:
                # Probing a resting key would answer 401 and push its rest
                # window out by another full block, extending the outage on
                # every refresh.
                accounts.append(entry)
                continue
            with self.official_credit_lock:
                cached = self.official_credit_cache.get(key_id)
                recent_error = self.official_credit_errors.get(key_id)
            if cached and now - cached[0] < OFFICIAL_ACCOUNT_TTL:
                entry.update(cached[1])
                accounts.append(entry)
                continue
            if recent_error and now - recent_error[0] < OFFICIAL_ACCOUNT_ERROR_TTL:
                entry["error"] = recent_error[1]
                accounts.append(entry)
                continue
            try:
                subscription = self.client.official_subscription(key=key, key_only=True)
            except OfficialAPIError as exc:
                reason = f"status {exc.status}" if exc.status else "transport"
                entry["error"] = reason
                with self.official_credit_lock:
                    self.official_credit_errors[key_id] = (now, reason)
                accounts.append(entry)
                continue
            try:
                used = max(0, int(subscription.get("character_count") or 0))
                limit = max(0, int(subscription.get("character_limit") or 0))
                reset = int(subscription.get("next_character_count_reset_unix") or 0)
            except (AttributeError, TypeError, ValueError):
                entry["error"] = "字段异常"
                with self.official_credit_lock:
                    self.official_credit_errors[key_id] = (now, "字段异常")
                accounts.append(entry)
                continue
            snapshot = {
                "used": used,
                "limit": limit,
                "remaining": limit - used,
                "reset_unix": reset,
            }
            entry.update(snapshot)
            with self.official_credit_lock:
                self.official_credit_cache[key_id] = (now, snapshot)
                self.official_credit_errors.pop(key_id, None)
            accounts.append(entry)
        # Same verdict the deep health check reports, so the panel and the
        # alert mail never disagree about whether the official side answers.
        ok, detail = self.official_health_cached()
        available_count = sum(1 for item in accounts if item["available"])
        return {
            "checked_at": int(now),
            "health": {"ok": ok, "detail": detail},
            "pool": {
                "total": len(accounts),
                "available": available_count,
                "resting": len(accounts) - available_count,
            },
            "reserve": self.cfg.official_credit_reserve,
            "accounts": accounts,
        }

    def official_budget_check(self, chars: int, voice: str | None = None) -> list[str]:
        """Reject a request before it can exceed either budget.

        Returns the keys that may serve the request, richest first, so the
        caller does not pay for the balance check on one account and then
        speak on another.
        """
        budget = self.cfg.official_monthly_char_budget
        if budget > 0:
            with self.official_usage_lock:
                usage = self._official_usage()
                if usage["chars"] + chars > budget:
                    raise OfficialQuotaError(
                        "官方情绪额度本月已用完 "
                        f"({usage['chars']}/{budget} 字符)；"
                        "不带方括号标签的请求仍会自动走 Vibi"
                    )
        estimate = max(
            1, math.ceil(max(0, chars) * self.cfg.official_credits_per_char)
        )
        keys, readable, unverified = self._official_credit_plan(estimate, voice)
        if keys:
            return keys
        return [self._official_serving_key(readable, unverified, estimate)]

    def _official_credit_plan(
        self, credits: int, voice: str | None = None
    ) -> tuple[list[str], int, str | None]:
        """Ranked usable keys, how many accounts answered, first unreadable one.

        `voice` narrows the pool to the accounts the listing places it on, so a
        voice cloned to both accounts follows the balance instead of the
        account that happened to speak it first. An unknown holder set keeps
        the whole pool: only the upstream can say where an unlisted voice lives.
        """
        needed = max(1, int(credits))
        holders = self.client.official_voice_holders_of(voice) if voice else None
        available = self.client.official_keys_available()
        if holders is not None and not any(
            self.client.official_key_id(key) in holders for key in available
        ):
            # The voice exists, but every account holding it is resting. A
            # quota error would send the user to re-clone a voice that comes
            # back on its own in a few minutes.
            raise OfficialVoiceAccountResting()
        candidates = [
            key
            for key in available
            if holders is None or self.client.official_key_id(key) in holders
        ]
        # Spare and team-bound accounts serve what only they hold; anything
        # the public pool can speak stays on the public pool.
        public = [
            key
            for key in candidates
            if self.client.official_key_id(key) not in self.client.official_reserved
        ]
        ranked: list[tuple[bool, int, str]] = []
        readable = 0
        unverified: str | None = None
        for key in public or candidates:
            account = self.official_account(key)
            if account is None:
                unverified = unverified or key
                continue
            readable += 1
            if account["limit"] <= 0:
                continue
            remaining = account["limit"] - account["used"]
            if remaining - self.cfg.official_credit_reserve < needed:
                continue
            # A draining account is the fallback: its copies elsewhere speak
            # first, so its users have already moved when it lapses.
            draining = self.client.official_key_id(key) in self.client.official_draining
            ranked.append((draining, -remaining, key))
        ranked.sort(key=lambda item: item[:2])
        return [key for _, _, key in ranked], readable, unverified

    def official_credit_check(self, credits: int) -> str:
        """Pick the pooled account with the most headroom; return its key.

        Non-TTS endpoints (sound effects, music, voice design) cost a fixed
        block per call rather than one credit per character, so they share this
        gate instead of the character-based budget above. An account whose
        balance cannot be read is skipped; the call only fails closed when no
        account can be verified — unless the operator opted into letting the
        upstream enforce the limit.
        """
        needed = max(1, int(credits))
        keys, readable, unverified = self._official_credit_plan(credits)
        if keys:
            return keys[0]
        return self._official_serving_key(readable, unverified, needed)

    def _official_serving_key(
        self, readable: int, unverified: str | None, needed: int
    ) -> str:
        """The one key left to try when no account showed enough headroom."""
        if self.cfg.official_allow_unverified_quota and unverified:
            # Balance reads are down; probing the other accounts would only add
            # another timeout to every call. Serve now and let the upstream
            # answer 402 when the real balance runs out.
            return unverified
        if self.cfg.official_allow_unverified_quota and not readable:
            # Operator opt-in: serve with any key and let the upstream answer
            # 402 when the real balance runs out; the local monthly budget
            # above still caps what this deployment spends.
            return self.client.pick_official_key()
        if not readable:
            raise OfficialQuotaError(
                "官方额度状态暂时不可用，已暂停官方合成；"
                "请稍后重试，或改用 语音-第三方"
            )
        raise OfficialQuotaError(
            f"官方 credits 额度不足（本次约需 {needed}，"
            f"{readable} 个账号都不够）；"
            "请改用 语音-第三方，或等官方额度重置"
        )

    def official_credit_spent(self, key: str | None = None) -> None:
        """Drop the cached usage so the next request re-reads the account."""
        with self.official_account_lock:
            if key is None:
                self.official_accounts.clear()
            else:
                self.official_accounts.pop(self.client.official_key_id(key), None)
        with self.official_credit_lock:
            if key is None:
                self.official_credit_cache.clear()
                self.official_credit_errors.clear()
            else:
                key_id = self.client.official_key_id(key)
                self.official_credit_cache.pop(key_id, None)
                # A key that just served a generation is readable again, so a
                # stale failure must not keep it marked as broken.
                self.official_credit_errors.pop(key_id, None)

    def official_realtime_token(self, max_duration_seconds: object) -> dict:
        """Mint a single-use token for a browser-side realtime Scribe session.

        The session bills whichever pooled account mints the token, so the
        credit gate runs before the mint; the duration cap bounds what one
        token can spend before the listener must reconnect.
        """
        self.require_elevenlabs_feature("实时转写")
        try:
            requested = int(str(max_duration_seconds))
        except (TypeError, ValueError):
            requested = OFFICIAL_REALTIME_SESSION_DEFAULT_SECONDS
        requested = max(
            OFFICIAL_REALTIME_SESSION_MIN_SECONDS,
            min(OFFICIAL_REALTIME_SESSION_MAX_SECONDS, requested),
        )
        key = self.official_credit_check(1)
        return self.client.official_realtime_token(key, requested)

    def invalidate_official_voices(self, *voice_ids: str) -> None:
        with self.official_voice_lock:
            self.official_voice_index_at = 0.0
            # A parked detail sweep must not outlive the voice it was parked
            # for: resuming after an add or delete has to see the new state.
            self.official_voice_detail_at = 0.0
            # The same goes for a library lookup: a voice just published must
            # not stay "missing" for its miss window.
            self.official_shared_cache.clear()
            # A deleted clone's cached detail would otherwise keep answering
            # the single-id probe for another TTL.
            for voice_id in voice_ids:
                self.official_voice_cache.pop(voice_id, None)

    def resolve_voice(self, raw: str) -> str:
        """Resolve an id, an alias or a display name to a voice id.

        Clients often send the name shown in the picker ("Sarah") instead of
        the id. Match display names case-insensitively before rejecting them.
        """
        name = str(raw or "").strip()
        if not name:
            return self.cfg.resolve_voice(raw)
        found = self._resolve_display_name(name, lambda value: value.lower())
        known = (
            name in self.cfg.official_voice_ids
            or name.lower() in OFFICIAL_VOICE_ALIAS_LOWER
            or name.lower() in self.cfg.voice_map
        )
        if found is None and not known and " " not in name:
            # Many RP clients refuse spaces in a voice field, so users type
            # "AdamLi" for "Adam Li" and were told the voice is not official.
            # Only after every exact match failed, so a spaced name keeps
            # winning over a squeezed one that happens to collide.
            found = self._resolve_display_name(
                name, lambda value: re.sub(r"[\s_.\-]+", "", value.lower())
            )
        if found:
            return found
        return self.cfg.resolve_voice(raw)

    def _resolve_display_name(self, name: str, fold) -> str | None:
        key = fold(name)
        if not key:
            return None

        def matches(display: str, *extra: str) -> bool:
            candidates = {fold(display)}
            candidates.update(fold(value) for value in extra if value)
            return key in candidates

        # Display names are matched first, and deliberately before the
        # "looks like an id" rule: every name in the picker is plain ASCII, so
        # "Nina" satisfied the id pattern and was sent upstream verbatim, where
        # the account answered a bare 400. A documented name this account
        # cannot speak keeps its own error instead of being looked up.
        if key not in OFFICIAL_VOICE_ALIAS_LOWER and name.capitalize() not in OFFICIAL_VOICE_UNAVAILABLE:
            index, _error = self.official_voice_map()
            copy_ids = self.client.official_mirror_ids()
            for voice in index.values():
                # A user's private clone must not capture a name another
                # caller types; it is only reachable by its id. The same goes
                # for a mirrored copy, which shares its original's name and
                # would otherwise shadow the site id that routes across both.
                if voice.get("category") == "cloned" or str(voice.get("voice_id") or "") in copy_ids:
                    continue
                curated = official_display_name(voice)
                labels = [curated, curated.split("·")[0].strip()]
                for account_name in [voice.get("name"), *(voice.get("alt_names") or [])]:
                    display = str(account_name or "")
                    labels += [display, official_base_name(display)]
                if matches(*labels):
                    return str(voice.get("voice_id") or "")
            for item in self.cfg.voice_catalog():
                display = str(item.get("name") or "")
                aliases = [str(value) for value in item.get("aliases") or []]
                if matches(display, display.split("·")[0].strip(), *aliases):
                    return str(item.get("voice_id") or "")
            # The picker labels a voice "Evan · 男声 · 温暖可信（中文）" while
            # the account calls it "Evan Zhao - …", so a user copying the
            # name before the dot sent "Evan" and got "not an official voice"
            # for a voice that is. Accept a given name when it points at
            # exactly one official voice; an ambiguous one still falls through.
            # This runs after the site presets so "Nina" keeps meaning the
            # Chinese preset rather than the official "Nina Yu".
            given: dict[str, set[str]] = {}
            for voice in index.values():
                if voice.get("category") == "cloned":
                    continue
                voice_id = str(voice.get("voice_id") or "")
                for account_name in [voice.get("name"), *(voice.get("alt_names") or [])]:
                    base = official_base_name(str(account_name or ""))
                    short = OFFICIAL_VOICE_DISPLAY_NAMES.get(base, "").split("·")[0].strip()
                    for label in (base, short):
                        first = label.split()[0].lower() if label.split() else ""
                        if first:
                            given.setdefault(first, set()).add(voice_id)
            if len(given.get(key, ())) == 1:
                return next(iter(given[key]))
        return None

    # ---- official media (internal endpoints, never exposed by nginx) ----
    def require_elevenlabs_feature(self, feature: str) -> None:
        if self.cfg.fish_ready and not self.cfg.official_keys:
            raise SpeechInputError(
                f"{feature}暂时不可用：官方合成通道已切换到 Fish，"
                "这个功能还没有 Fish 版本。无需重复提交，也不会扣费。"
            )

    def sound_generation(
        self,
        text,
        duration_seconds=None,
        prompt_influence=None,
        loop: bool = False,
        model_id: str = "",
    ) -> bytes:
        self.require_elevenlabs_feature("音效生成")
        body_text = str(text or "").strip()
        if not body_text:
            raise SpeechInputError("text is required")
        if len(body_text) > OFFICIAL_SOUND_MAX_CHARS:
            raise SpeechInputError(
                f"text exceeds {OFFICIAL_SOUND_MAX_CHARS} characters"
            )
        body: dict[str, object] = {"text": body_text}
        if duration_seconds is not None:
            try:
                duration = float(duration_seconds)
            except (TypeError, ValueError):
                raise SpeechInputError("duration_seconds must be a number") from None
            if not 0.5 <= duration <= OFFICIAL_SOUND_MAX_SECONDS:
                raise SpeechInputError(
                    "duration_seconds must be between 0.5 and 30"
                )
            body["duration_seconds"] = duration
        if prompt_influence is not None:
            try:
                influence = float(prompt_influence)
            except (TypeError, ValueError):
                raise SpeechInputError("prompt_influence must be a number") from None
            if not 0 <= influence <= 1:
                raise SpeechInputError("prompt_influence must be between 0 and 1")
            body["prompt_influence"] = influence
        if loop:
            body["loop"] = True
        # v2 is deprecated (removed 2027-03-01) and still the upstream default,
        # so name v3 explicitly instead of inheriting the old one.
        body["model_id"] = model_id or "eleven_text_to_sound_v3"
        if body["model_id"] not in ("eleven_text_to_sound_v2", "eleven_text_to_sound_v3"):
            raise SpeechInputError("unknown sound generation model")
        # Without an explicit duration the upstream decides; assume the worst
        # case for the credit gate rather than under-reserve.
        duration_hint = float(
            body.get("duration_seconds") or OFFICIAL_SOUND_MAX_SECONDS
        )
        key = self.official_credit_check(
            math.ceil(duration_hint * OFFICIAL_SOUND_CREDITS_PER_SECOND)
        )
        audio = self.client.official_audio(
            "/v1/sound-generation?output_format="
            + urllib.parse.quote(OFFICIAL_ELEVENLABS_OUTPUT_FORMAT, safe=""),
            body,
            OFFICIAL_SOUND_TIMEOUT,
            key,
        )
        self.official_credit_spent(key)
        return audio

    def music(
        self,
        prompt,
        music_length_ms=None,
        model_id: str = "",
        force_instrumental: bool = False,
    ) -> bytes:
        self.require_elevenlabs_feature("音乐生成")
        body_prompt = str(prompt or "").strip()
        if not body_prompt:
            raise SpeechInputError("prompt is required")
        if len(body_prompt) > 2000:
            raise SpeechInputError("prompt exceeds 2000 characters")
        if music_length_ms is None:
            length = 30000
        elif isinstance(music_length_ms, bool) or not isinstance(
            music_length_ms, (int, float)
        ):
            raise SpeechInputError("music_length_ms must be a number")
        else:
            length = int(music_length_ms)
        if not OFFICIAL_MUSIC_MIN_MS <= length <= OFFICIAL_MUSIC_MAX_MS:
            raise SpeechInputError(
                "music_length_ms must be between "
                f"{OFFICIAL_MUSIC_MIN_MS} and {OFFICIAL_MUSIC_MAX_MS}"
            )
        model = model_id or "music_v2_5"
        if model not in OFFICIAL_MUSIC_MODELS:
            raise SpeechInputError("unknown music model")
        body: dict[str, object] = {
            "prompt": body_prompt,
            "music_length_ms": length,
            "model_id": model,
        }
        if force_instrumental:
            body["force_instrumental"] = True
        key = self.official_credit_check(
            math.ceil(length / 1000 * OFFICIAL_MUSIC_CREDITS_PER_SECOND)
        )
        audio = self.client.official_audio(
            "/v1/music?output_format="
            + urllib.parse.quote(OFFICIAL_ELEVENLABS_OUTPUT_FORMAT, safe=""),
            body,
            OFFICIAL_MUSIC_TIMEOUT,
            key,
        )
        self.official_credit_spent(key)
        return audio

    def fish_voice_design_previews(
        self,
        voice_description,
        text="",
        guidance_scale=None,
        language=None,
        n=None,
        speed=None,
        num_step=None,
        instruct_guidance_scale=None,
        seed=None,
    ) -> dict:
        description = str(voice_description or "").strip()
        if not 1 <= len(description) <= 2000:
            raise SpeechInputError("voice_description must be 1-2000 characters")
        reference_text = str(text or "").strip() or "你好，这是我的新音色。"
        if len(reference_text) > 150:
            raise SpeechInputError("reference_text must be at most 150 characters")
        try:
            language_code = normalize_language(str(language or "zh"))
        except ValueError:
            raise SpeechInputError("unsupported language") from None
        try:
            count = 3 if n is None else int(n)
        except (TypeError, ValueError, OverflowError):
            raise SpeechInputError("n must be an integer") from None
        if not 1 <= count <= 4:
            raise SpeechInputError("n must be between 1 and 4")
        payload: dict[str, object] = {
            "instruction": description,
            "reference_text": reference_text,
            "language": language_code,
            "n": count,
        }
        for key, value in (
            ("speed", speed),
            ("guidance_scale", guidance_scale),
            ("instruct_guidance_scale", instruct_guidance_scale),
        ):
            if value is None:
                continue
            try:
                number = float(value)
            except (TypeError, ValueError, OverflowError):
                raise SpeechInputError(f"{key} must be a number") from None
            if not math.isfinite(number):
                raise SpeechInputError(f"{key} must be a finite number")
            if key == "speed":
                if not 0 < number <= 3:
                    raise SpeechInputError("speed must be greater than 0 and at most 3")
            elif number < 0:
                raise SpeechInputError(f"{key} must be non-negative")
            payload[key] = number
        if num_step is not None:
            try:
                steps = int(num_step)
            except (TypeError, ValueError, OverflowError):
                raise SpeechInputError("num_step must be an integer") from None
            if not 1 <= steps <= 128:
                raise SpeechInputError("num_step must be between 1 and 128")
            payload["num_step"] = steps
        if seed is not None:
            try:
                payload["seed"] = int(seed)
            except (TypeError, ValueError, OverflowError):
                raise SpeechInputError("seed must be an integer") from None
        account = self._fish_pick_design_account()
        if account is None:
            raise FishAPIError(503)
        result = self.client.fish_voice_design(account, payload)
        previews = []
        for index, candidate in enumerate(result.get("candidates") or []):
            if not isinstance(candidate, dict):
                continue
            candidate_id = str(candidate.get("id") or candidate.get("generated_voice_id") or "").strip()
            signature = str(candidate.get("signature") or "").strip()
            audio = candidate.get("audio_base64")
            if not candidate_id or not signature or not isinstance(audio, str) or not audio:
                continue
            duration_ms = candidate.get("duration_ms")
            try:
                duration = float(duration_ms) / 1000 if duration_ms is not None else None
            except (TypeError, ValueError):
                duration = None
            previews.append(
                {
                    "audio_base_64": audio,
                    "generated_voice_id": candidate_id,
                    "signature": signature,
                    "account_id": account.account_id,
                    "media_type": "audio/wav",
                    "duration_secs": duration,
                    "language": str(candidate.get("language") or language_code),
                    "text": str(candidate.get("text") or reference_text),
                    "index": candidate.get("index", index),
                }
            )
        if not previews:
            raise FishAPIError(502)
        return {"previews": previews}

    def voice_design_previews(
        self,
        voice_description,
        text="",
        guidance_scale=None,
        should_enhance=None,
        language=None,
        n=None,
        speed=None,
        num_step=None,
        instruct_guidance_scale=None,
        seed=None,
    ) -> dict:
        if self.cfg.fish_ready and not self.cfg.official_keys:
            return self.fish_voice_design_previews(
                voice_description,
                text,
                guidance_scale,
                language,
                n,
                speed,
                num_step,
                instruct_guidance_scale,
                seed,
            )
        self.require_elevenlabs_feature("音色设计")
        description = str(voice_description or "").strip()
        if not 20 <= len(description) <= 1000:
            raise SpeechInputError(
                "voice_description must be 20-1000 characters"
            )
        body: dict[str, object] = {"voice_description": description}
        preview_text = str(text or "").strip()
        if preview_text:
            # The provider rejects preview text shorter than 100 characters.
            if len(preview_text) < 100:
                raise SpeechInputError("text must be at least 100 characters")
            if len(preview_text) > 1000:
                raise SpeechInputError("text exceeds 1000 characters")
            body["text"] = preview_text
        else:
            # Upstream requires one of text/auto_generate_text; without it the
            # request fails with "You need to provide either 'text' or
            # 'auto_generate_text'".
            body["auto_generate_text"] = True
        if guidance_scale is not None:
            try:
                scale = float(guidance_scale)
            except (TypeError, ValueError):
                raise SpeechInputError("guidance_scale must be a number") from None
            if not 0 <= scale <= 100:
                raise SpeechInputError("guidance_scale must be between 0 and 100")
            body["guidance_scale"] = scale
        if should_enhance is not None:
            if not isinstance(should_enhance, bool):
                raise SpeechInputError("should_enhance must be a boolean")
            body["should_enhance"] = should_enhance
        key = self.official_credit_check(OFFICIAL_VOICE_DESIGN_CREDITS)
        payload = self.client.official_json_post(
            "/v1/text-to-voice/create-previews",
            body,
            OFFICIAL_VOICE_DESIGN_TIMEOUT,
            OFFICIAL_VOICE_DESIGN_MAX_BYTES,
            key=key,
        )
        raw = payload.get("previews") if isinstance(payload, dict) else None
        if not isinstance(raw, list) or not any(
            isinstance(item, dict) and item.get("generated_voice_id")
            for item in raw
        ):
            raise OfficialAPIError(502)
        # A generated voice preview only exists on the account that made it, so
        # the create call has to come back to this key.
        for item in raw:
            if isinstance(item, dict) and item.get("generated_voice_id"):
                self.client.remember_official_voice_key(
                    str(item["generated_voice_id"]), key
                )
                self.client.remember_official_voice_holder(
                    str(item["generated_voice_id"]), key
                )
        self.official_credit_spent(key)
        # Pass the official payload through untouched: the Go side and the
        # studio render the provider's own preview fields.
        return payload

    def voice_remix_previews(
        self,
        voice_id,
        voice_description,
        text="",
        guidance_scale=None,
    ) -> dict:
        """Remix an existing account voice from a description.

        Eligible sources are the account's own IVC clones and Voice Design
        voices. The result is a new preview; saving it goes through the same
        create call as a Voice Design voice.
        """
        vid = str(voice_id or "").strip()
        if not VOICE_ID_RE.fullmatch(vid):
            raise SpeechInputError("voice_id is invalid")
        description = str(voice_description or "").strip()
        if not 20 <= len(description) <= 1000:
            raise SpeechInputError("voice_description must be 20-1000 characters")
        body: dict[str, object] = {"voice_description": description}
        preview_text = str(text or "").strip()
        if preview_text:
            if len(preview_text) < 100:
                raise SpeechInputError("text must be at least 100 characters")
            if len(preview_text) > 1000:
                raise SpeechInputError("text exceeds 1000 characters")
            body["text"] = preview_text
        else:
            body["auto_generate_text"] = True
        if guidance_scale is not None:
            try:
                scale = float(guidance_scale)
            except (TypeError, ValueError):
                raise SpeechInputError("guidance_scale must be a number") from None
            if not 0 <= scale <= 100:
                raise SpeechInputError("guidance_scale must be between 0 and 100")
            body["guidance_scale"] = scale
        key = self.official_credit_check(OFFICIAL_VOICE_DESIGN_CREDITS)
        payload = self.client.official_json_post(
            f"/v1/text-to-voice/{urllib.parse.quote(vid, safe='')}/remix",
            body,
            OFFICIAL_VOICE_DESIGN_TIMEOUT,
            OFFICIAL_VOICE_DESIGN_MAX_BYTES,
            key=key,
        )
        raw = payload.get("previews") if isinstance(payload, dict) else None
        if not isinstance(raw, list) or not any(
            isinstance(item, dict) and item.get("generated_voice_id") for item in raw
        ):
            raise OfficialAPIError(502)
        for item in raw:
            if isinstance(item, dict) and item.get("generated_voice_id"):
                self.client.remember_official_voice_key(
                    str(item["generated_voice_id"]), key
                )
                self.client.remember_official_voice_holder(
                    str(item["generated_voice_id"]), key
                )
        self.official_credit_spent(key)
        return payload

    def voice_design_create(
        self,
        voice_name,
        voice_description,
        generated_voice_id,
        audio_base64="",
        reference_text="",
        language="",
        design_signature="",
        design_account_id="",
    ) -> dict:
        name = str(voice_name or "").strip()
        if not 1 <= len(name) <= 100:
            raise SpeechInputError("voice_name must be 1-100 characters")
        description = str(voice_description or "").strip()
        if not 1 <= len(description) <= 2000:
            raise SpeechInputError("voice_description must be 1-2000 characters")
        generated = str(generated_voice_id or "").strip()
        if not VOICE_ID_RE.fullmatch(generated):
            raise SpeechInputError("invalid generated_voice_id")
        if self.cfg.fish_ready and not self.cfg.official_keys:
            signature = str(design_signature or "").strip()
            if not signature:
                raise SpeechInputError("missing voice-design signature")
            encoded = str(audio_base64 or "").strip()
            if encoded.startswith("data:"):
                marker = "base64,"
                if marker not in encoded:
                    raise SpeechInputError("invalid designed audio")
                encoded = encoded.split(marker, 1)[1]
            try:
                sample = base64.b64decode(encoded, validate=True)
            except (ValueError, base64.binascii.Error):
                raise SpeechInputError("invalid designed audio") from None
            if not sample or len(sample) > MAX_VOICE_UPLOAD:
                raise SpeechInputError("designed audio is empty or too large")
            voice_id = "a" + uuid.uuid4().hex[:16]
            requested_account = str(design_account_id or "").strip()
            account = next(
                (
                    item
                    for item in self.cfg.fish_design_accounts
                    if item.account_id == requested_account
                ),
                None,
            ) if requested_account else self._fish_pick_design_account()
            if account is None:
                raise SpeechInputError("voice-design account is no longer available")
            labels = {"language": str(language or "")} if language else {}
            try:
                reference_id, languages = self.client.fish_clone(
                    account,
                    voice_id,
                    sample,
                    labels,
                    title=name,
                    description=description,
                    texts=[str(reference_text or "").strip()] if reference_text else [],
                    voice_design_signatures=[signature],
                )
            except FishAPIError as exc:
                raise OfficialAPIError(
                    exc.status or 502,
                    generation_request=True,
                    detail="Fish 音色保存失败，请稍后再试",
                ) from exc
            except ValueError as exc:
                raise SpeechInputError(str(exc)) from None
            tags = fish_voice_tags(labels, languages)
            try:
                self.client.fish_update_tags(account, reference_id, tags, title=name)
            except FishAPIError as exc:
                LOG.warning("fish designed voice tags failed voice=%s status=%s", voice_id, exc.status or "transport")
            with self.fish_lock:
                self.fish_clones[voice_id] = {
                    "a": account.account_id,
                    "r": reference_id,
                    "t": tags,
                }
                self._save_fish_clones()
            self.invalidate_official_voices()
            return {"voice_id": voice_id, "name": name}
        self.require_elevenlabs_feature("音色设计")
        if not 20 <= len(description) <= 1000:
            raise SpeechInputError(
                "voice_description must be 20-1000 characters"
            )
        generated = str(generated_voice_id or "").strip()
        if not VOICE_ID_RE.fullmatch(generated):
            raise SpeechInputError("invalid generated_voice_id")
        payload = self.client.official_json_post(
            "/v1/text-to-voice",
            {
                "voice_name": name,
                "voice_description": description,
                "generated_voice_id": generated,
            },
            OFFICIAL_VOICE_DESIGN_TIMEOUT,
            key=self.client.official_voice_key(generated),
        )
        voice_id = payload.get("voice_id") if isinstance(payload, dict) else None
        if not isinstance(voice_id, str) or not voice_id:
            raise OfficialAPIError(502)
        # The new voice must be routable immediately, otherwise the smart group
        # would send it to Vibi and fail with "voice not found".
        self.invalidate_official_voices()

        # A designed voice exists only on the account it was saved to; keep
        # its takes now so a lapsed or banned account cannot take it along.
        # The nightly keep-all catches whatever this misses.
        def keep() -> None:
            try:
                self.official_clone_keep(voice_id)
            except (OfficialCloneError, OfficialAPIError, RuntimeError) as exc:
                LOG.warning("voice design keep failed voice=%s: %s", voice_id, exc)
                return
            if self.voiceprint_available():
                try:
                    self.official_fingerprint(voice_id)
                except (OfficialCloneError, OfficialAPIError, RuntimeError, OSError) as exc:
                    LOG.warning("voiceprint record failed voice=%s: %s", voice_id, exc)

        threading.Thread(target=keep, daemon=True).start()
        return payload

    def official_upload(
        self, route: str, body: bytes, content_type: str
    ) -> tuple[bytes, str]:
        """Forward a multipart upload verbatim to the official account.

        Audio Isolation bills per minute of input and Forced Alignment per
        request; neither reports its cost ahead of time, so the gate only checks
        that the account can pay for anything at all instead of reserving a
        measured block.
        """
        self.require_elevenlabs_feature(OFFICIAL_PAUSABLE_FEATURES.get(route, (route, "这个音频工具"))[1])
        upstream_path, timeout = OFFICIAL_UPLOAD_ROUTES[route]
        key = self.official_credit_check(1)
        payload, mime = self.client.official_raw(
            upstream_path, body, content_type, timeout, key
        )
        self.official_credit_spent(key)
        return payload, mime

    # ---- official clones (internal endpoints, the gateway owns users) ----
    def official_clone_quota(self, key: str | None = None) -> dict:
        if not self.cfg.official_keys and self.cfg.fish_ready:
            with self.fish_lock:
                slots_used = len(self.fish_clones)
            return {
                "provider": "fish",
                "slots_used": slots_used,
                "slot_limit": -1,
                "edits_used": 0,
                "edit_limit": -1,
                "reset_unix": 0,
            }
        payload = self.client.official_subscription(key=key, key_only=key is not None)
        try:
            return {
                "slots_used": int(payload["voice_slots_used"]),
                "slot_limit": int(payload["voice_limit"]),
                "edits_used": int(payload["voice_add_edit_counter"]),
                "edit_limit": int(payload["max_voice_add_edits"]),
                "reset_unix": int(payload.get("next_character_count_reset_unix") or 0),
            }
        except (KeyError, TypeError, ValueError):
            raise OfficialAPIError(502) from None

    def official_clone_admit(self, key: str | None = None) -> None:
        """Refuse before uploading: a rejected add can still burn an edit.

        The gateway already checked and stowed under its own lock; this is the
        last word from the account itself in case the two disagree. `key`
        names the account that would spend the slot: callers that already
        chose it must pass it, because a round-robin probe can read the other
        account's counters.
        """
        quota = self.official_clone_quota(key)
        if quota.get("provider") == "fish":
            return
        if quota["edits_used"] >= quota["edit_limit"]:
            raise OfficialCloneError(
                429, "edits_exhausted", "本月官方克隆次数已用完"
            )
        if quota["slots_used"] >= quota["slot_limit"]:
            raise OfficialCloneError(409, "slots_full", "官方克隆名额已满")

    def official_clone_path(self, site_id: str) -> Path:
        # VOICE_ID_RE starts with an alphanumeric, so neither ".." nor the
        # ".tmp-" staging directories can be addressed through a site id.
        if not VOICE_ID_RE.fullmatch(site_id or ""):
            raise OfficialCloneError(400, "bad_request", "invalid voice id")
        return self.cfg.official_clone_dir / site_id

    @staticmethod
    def official_clone_name(raw) -> str:
        name = str(raw or "").strip()
        if not 1 <= len(name) <= 100 or any(
            ord(char) < 32 or ord(char) == 127 for char in name
        ):
            raise OfficialCloneError(400, "bad_request", "name must be 1-100 characters")
        return name

    def official_clone_labels(self, voice: str, bundle: Path | None = None) -> dict:
        """Read the site's display labels for a kept clone, newest source first."""
        labels: dict[str, str] = {}
        if bundle is not None:
            try:
                meta = json.loads((bundle / "meta.json").read_text(encoding="utf-8"))
            except (OSError, ValueError):
                meta = {}
            if isinstance(meta, dict) and isinstance(meta.get("labels"), dict):
                labels = {
                    str(key): str(value)
                    for key, value in meta["labels"].items()
                    if str(value).strip()
                }
        if labels or not NEWAPI_DB_PATH:
            return labels
        try:
            uri = "file:" + NEWAPI_DB_PATH + "?mode=ro"
            with contextlib.closing(sqlite3.connect(uri, uri=True, timeout=1.0)) as db:
                row = db.execute(
                    "SELECT language_tag, gender, accent FROM user_voices "
                    "WHERE voice_id = ? LIMIT 1",
                    (voice,),
                ).fetchone()
        except Exception:
            LOG.debug("official clone label lookup failed voice=%s", voice, exc_info=True)
            return labels
        if row:
            for key, value in zip(("language", "gender", "accent"), row):
                if value and str(value).strip():
                    labels[key] = str(value).strip()
        return labels

    def official_clone_samples(
        self, directory: Path
    ) -> tuple[list[tuple[str, str, bytes]], dict]:
        """Every kept take for a clone, in upload order, plus its metadata.

        A voice cloned on the provider's own site keeps all the takes it was
        built from, and more clean audio is the only thing that makes an
        instant clone sound like its source. The first take also stays in
        ``sample.bin`` so an older build of this adapter can still rebuild the
        voice; every take lives in ``samples/`` and is listed in ``meta.json``.
        """
        try:
            meta = json.loads((directory / "meta.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            # The takes alone are enough to rebuild; meta only refines them.
            meta = {}
        if not isinstance(meta, dict):
            meta = {}

        def read(path: Path) -> bytes:
            try:
                return path.read_bytes()
            except FileNotFoundError:
                return b""
            except OSError as exc:
                LOG.warning(
                    "official clone sample unreadable voice=%s: %s", directory.name, exc
                )
                raise OfficialCloneError(
                    502, "upstream_error", "official clone sample could not be read"
                ) from None

        samples: list[tuple[str, str, bytes]] = []
        entries = meta.get("samples")
        kept = directory / "samples"
        if kept.is_dir() and isinstance(entries, list):
            for entry in entries:
                if not isinstance(entry, dict):
                    continue
                file_name = str(entry.get("file") or "")
                # Meta is written by this adapter, but a restored bundle can
                # carry hand-edited values; never let one escape the directory.
                if not file_name or file_name.startswith(".") or "/" in file_name:
                    continue
                data = read(kept / file_name)
                if data:
                    samples.append(
                        (
                            str(entry.get("filename") or file_name),
                            str(entry.get("content_type") or "application/octet-stream"),
                            data,
                        )
                    )
        if samples:
            return samples, meta
        legacy = read(directory / "sample.bin")
        if legacy:
            samples.append(
                (
                    str(meta.get("filename") or "sample"),
                    str(meta.get("content_type") or "application/octet-stream"),
                    legacy,
                )
            )
        return samples, meta

    @staticmethod
    def official_clone_has_sample(directory: Path) -> bool:
        """Whether at least one kept take could rebuild this clone.

        Only the shape is checked — stowing must not read a 10 MB sample just
        to answer yes, and the restore path reads the bytes properly.
        """
        if (directory / "sample.bin").is_file():
            return True
        kept = directory / "samples"
        try:
            return any(
                entry.is_file() and entry.stat().st_size > 0
                for entry in kept.iterdir()
            )
        except OSError:
            return False

    def official_clone_bundle(self, voice_id: str) -> Path | None:
        """The kept bundle behind a voice id, or None when nothing is kept.

        A restored clone keeps its bundle under the permanent site id while
        the account answers to the id the restore got, and listings, holders
        and mirrors all speak that upstream id. Restores write it into
        `meta.json`, so either id finds the same takes.
        """
        try:
            directory = self.official_clone_path(voice_id)
        except OfficialCloneError:
            return None
        if directory.is_dir():
            return directory
        try:
            entries = list(self.cfg.official_clone_dir.iterdir())
        except OSError:
            return None
        for entry in entries:
            if entry.name.startswith(".") or not entry.is_dir():
                continue
            try:
                meta = json.loads((entry / "meta.json").read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            if isinstance(meta, dict) and meta.get("upstream_voice_id") == voice_id:
                return entry
        return None

    def official_mirror_report(self) -> dict:
        """Exclusive voices and the copies that already exist, for the panel.

        A voice on only one account cannot be balanced by routing, so the
        operator needs the list of them next to the credit each account has
        left. Whether a copy can be made is decided from the category: a
        professional voice keeps its samples behind the provider's own
        workspace, while instant clones and Voice Design voices expose theirs.
        """
        index, official_error = self.official_voice_map()
        accounts = []
        for key in self.client.official_keys_available():
            account = self.official_account(key)
            remaining = (
                None
                if account is None or account["limit"] <= 0
                else account["limit"] - account["used"]
            )
            accounts.append({"key_id": self.client.official_key_id(key)[:8], "remaining": remaining})
        mirrors = self.client.official_mirror_snapshot()
        copy_ids = self.client.official_mirror_ids()
        voices = []
        for voice_id, voice in sorted(index.items()):
            if voice_id in copy_ids:
                continue
            copies = dict(mirrors.get(voice_id) or {})
            # A copy puts the site id on a second account, but the voice is
            # still exclusive: only the account holding the original counts.
            holders = (
                (self.client.official_voice_holders_of(voice_id) or frozenset())
                - frozenset(copies)
            )
            if len(holders) != 1:
                continue
            category = str(voice.get("category") or "")
            voices.append(
                {
                    "voice_id": voice_id,
                    "name": str(voice.get("name") or ""),
                    "category": category,
                    "holder": sorted(holders)[0][:8],
                    "mirrorable": category == "cloned" or category == "generated",
                    "mirrored": sorted(key_id[:8] for key_id in copies),
                }
            )
        return {
            "accounts": accounts,
            "voices": voices,
            # An empty list after a failed listing would read as "every voice
            # is on both accounts", which is the opposite of the truth.
            "official_error": "" if official_error is None else str(official_error),
        }

    def official_mirror_create(self, voice_id: str) -> dict:
        """Re-create an exclusive voice on the other account, under a new id.

        The site id stays the one callers use; the registry maps it to the id
        the copy got, so the balance gate can route between the two accounts.
        """
        voice_id = str(voice_id or "").strip()
        if not VOICE_ID_RE.fullmatch(voice_id):
            raise OfficialAPIError(400, detail="invalid voice id")
        # A copy is a real upstream voice, so read the listing first: an
        # account that has held the voice since the last refresh must not get
        # a duplicate, and the sample must come from the account that owns it.
        self.invalidate_official_voices()
        self.official_voice_map()
        holders = self.client.official_voice_holders_of(voice_id)
        if not holders:
            raise OfficialAPIError(404, detail="账号列表里没有这个音色，先刷新音色列表再试")
        available = self.client.official_keys_available()
        source_keys = [
            key for key in available if self.client.official_key_id(key) in holders
        ]
        if not source_keys:
            raise OfficialAPIError(409, detail="这个音色所在的账号正在恢复，几分钟后再试")
        copies = dict(self.client.official_mirror_snapshot().get(voice_id) or {})
        untouched = [
            key
            for key in available
            if self.client.official_key_id(key) not in holders and self.official_placeable(key)
        ]
        target = self.official_copy_target(untouched, OFFICIAL_LIBRARY_SLOT_RESERVE)
        if target is None:
            if not untouched:
                # Every other account already carries a copy; asking again is
                # the operator checking the row, not an error. The copy may
                # exist, but this call did not make one: saying otherwise
                # shows a success toast for a no-op.
                return {
                    "voice_id": voice_id,
                    "mirrored": False,
                    "reason": "另一个可用账号都已有副本" if copies else "没有另一个可用账号",
                }
            return {"voice_id": voice_id, "mirrored": False, "reason": "另一个账号没有空闲音色位"}
        # The copy lands on the target, so only the target's monthly create
        # counter decides whether this call would burn an edit. A read-side
        # stall must not block a rebuild from kept takes: the add itself is
        # still the last word.
        try:
            self.official_clone_admit(target)
        except OfficialAPIError:
            LOG.warning(
                "official mirror admission unreadable key=%s",
                self.client.official_key_id(target)[:8],
            )
        name, samples = self._official_mirror_samples(voice_id, source_keys)
        directory = self.official_clone_bundle(voice_id)
        mirror_id, verdict = self.official_voice_add_checked(name, samples, target, directory)
        self.official_voiceprint_note(
            directory,
            {
                "kind": "mirror",
                "voice_id": mirror_id,
                "key_id": self.client.official_key_id(target)[:8],
                "at": int(time.time()),
                **verdict,
            },
        )
        self.client.remember_official_mirror(voice_id, target, mirror_id)
        self._store_official_mirrors()
        self.invalidate_official_voices(voice_id)
        LOG.info(
            "official mirror created voice=%s takes=%d key=%s",
            voice_id,
            len(samples),
            self.client.official_key_id(target)[:8],
        )
        return {
            "voice_id": voice_id,
            "mirrored": True,
            "mirror_voice_id": mirror_id,
            "key_id": self.client.official_key_id(target)[:8],
            "voiceprint": verdict,
        }

    def official_mirror_remove(self, voice_id: str) -> dict:
        """Take back every copy, leaving the original voice alone."""
        voice_id = str(voice_id or "").strip()
        if not VOICE_ID_RE.fullmatch(voice_id):
            raise OfficialAPIError(400, detail="invalid voice id")
        mirrors = dict(self.client.official_mirror_snapshot().get(voice_id) or {})
        removed = []
        for key in self.cfg.official_keys:
            key_id = self.client.official_key_id(key)
            mirror_id = mirrors.get(key_id)
            if not mirror_id:
                continue
            try:
                self.client.official_voice_delete(mirror_id)
            except OfficialAPIError as exc:
                if exc.status != 404:
                    raise
            self.client.forget_official_voice_holder_id(voice_id, key_id)
            self.client.forget_official_mirror(voice_id, key_id)
            removed.append(key_id[:8])
        self._store_official_mirrors()
        self.invalidate_official_voices()
        LOG.info("official mirror removed voice=%s copies=%d", voice_id, len(removed))
        return {"voice_id": voice_id, "removed": removed}

    def _official_mirror_samples(
        self, voice_id: str, source_keys: list[str]
    ) -> tuple[str, list[tuple[str, str, bytes]]]:
        """The name and takes to rebuild a voice on another account.

        The copy this site kept comes first: it needs no downloads and holds
        the original upload order. Voices cloned on the provider's own site
        still expose their takes, so they are fetched one by one.
        """
        directory = self.official_clone_bundle(voice_id)
        if directory is not None:
            try:
                samples, meta = self.official_clone_samples(directory)
                if samples:
                    return (
                        self.official_clone_name(meta.get("name") or voice_id),
                        samples,
                    )
            except OfficialCloneError as exc:
                # The handler speaks OfficialAPIError; a broken kept bundle is
                # the same refusal, just reported by the clone code.
                raise OfficialAPIError(exc.status, detail=str(exc)) from None
        name, takes = self.official_upstream_takes(voice_id, source_keys)
        return name, [
            (
                str(sample.get("file_name") or "sample.bin"),
                str(sample.get("mime_type") or "audio/mpeg"),
                audio,
            )
            for sample, audio in takes
        ]

    def official_upstream_takes(
        self, voice_id: str, source_keys: list[str]
    ) -> tuple[str, list[tuple[dict, bytes]]]:
        """The takes the provider still serves for a voice, one download each.

        These are not the uploaded bytes: the provider strips ID3 tags (and
        embedded cover art) before serving a sample, so its `hash` — the md5
        of the original upload — never matches a download. The audio frames
        are what a clone is built from, and a kept upload is still preferred
        whenever one exists.
        """
        detail = None
        holder = None
        for key in source_keys:
            try:
                detail = self.client.official_voice(voice_id, key=key)
                holder = key
                break
            except OfficialAPIError:
                continue
        if detail is None or holder is None:
            raise OfficialAPIError(502, detail="读不到这个音色的资料，稍后再试")
        takes: list[tuple[dict, bytes]] = []
        total = 0
        for sample in detail.get("samples") or []:
            if not isinstance(sample, dict) or not sample.get("sample_id"):
                continue
            try:
                audio = self.client.official_sample_audio(
                    voice_id, str(sample["sample_id"]), holder
                )
            except OfficialAPIError:
                continue
            if not audio:
                continue
            if total + len(audio) > MAX_AUDIO:
                break
            total += len(audio)
            takes.append((sample, audio))
        if not takes:
            raise OfficialAPIError(
                409,
                detail="这个音色的样本取不回来（多见于专业音色），需要到官方后台手工处理",
            )
        return self.official_clone_name(detail.get("name") or voice_id), takes

    # ---- account registry ------------------------------------------------
    def official_placeable(self, key: str) -> bool:
        """May new voices land here? Spare, team and draining accounts: no."""
        key_id = self.client.official_key_id(key)
        return (
            key_id not in self.client.official_reserved
            and key_id not in self.client.official_draining
        )

    def official_copy_target(self, keys: list[str], reserve: int) -> str | None:
        """The account with more than `reserve` free slots and the most credit."""
        ranked: list[tuple[int, str]] = []
        for key in keys:
            health = self.official_account_entry(self.client.official_key_id(key)).get("health") or {}
            if health.get("can_clone") is False:
                continue
            slots = self.client.official_voice_slots(key)
            if slots is None or slots[1] - slots[0] <= reserve:
                continue
            account = self.official_account(key)
            remaining = (
                0
                if account is None or account["limit"] <= 0
                else account["limit"] - account["used"]
            )
            ranked.append((remaining, key))
        if not ranked:
            return None
        ranked.sort(key=lambda item: item[0], reverse=True)
        return ranked[0][1]

    def _official_registry_path(self) -> Path:
        return self.cfg.cache_dir / OFFICIAL_ACCOUNT_FILE

    def _load_official_registry(self) -> tuple[dict[str, dict], dict[str, int]]:
        try:
            raw = json.loads(self._official_registry_path().read_text("utf-8"))
        except FileNotFoundError:
            return {}, {}
        except (OSError, ValueError) as exc:
            raise RuntimeError("official account registry cannot be read safely") from exc
        accounts = raw.get("accounts") if isinstance(raw, dict) else None
        cancelled = raw.get("cancelled_teams", {}) if isinstance(raw, dict) else None
        if not isinstance(accounts, dict) or not isinstance(cancelled, dict):
            raise RuntimeError("invalid official account registry")
        if any(not isinstance(entry, dict) for entry in accounts.values()) or any(
            not OFFICIAL_TEAM_RE.fullmatch(team)
            or isinstance(timestamp, bool)
            or not isinstance(timestamp, int)
            or timestamp <= 0
            for team, timestamp in cancelled.items()
        ):
            raise RuntimeError("invalid official account registry entries")
        return accounts, cancelled

    def _store_official_registry(self, *, required: bool = False) -> None:
        path = self._official_registry_path()
        with self.official_registry_lock:
            snapshot = {key_id: dict(entry) for key_id, entry in self.official_registry.items()}
            try:
                path.parent.mkdir(parents=True, exist_ok=True)
                tmp = path.with_suffix(".tmp")
                with tmp.open("w", encoding="utf-8") as stream:
                    json.dump(
                        {"saved_at": time.time(), "accounts": snapshot,
                         "cancelled_teams": self.official_cancelled_teams},
                        stream, ensure_ascii=False, indent=1,
                    )
                    stream.flush()
                    os.fsync(stream.fileno())
                tmp.replace(path)
                if os.name != "nt":
                    directory = os.open(path.parent, os.O_RDONLY)
                    try:
                        os.fsync(directory)
                    finally:
                        os.close(directory)
            except OSError as exc:
                LOG.warning("official account registry write failed: %s", exc)
                if required:
                    raise OfficialAPIError(503, detail="Account assignment could not be saved") from exc

    def official_account_entry(self, key_id: str) -> dict:
        with self.official_registry_lock:
            return dict(self.official_registry.get(key_id) or {})

    @staticmethod
    def official_account_deadline(entry: dict) -> int | None:
        """When the account stops serving: the operator's date or a lapse seen upstream."""
        health = entry.get("health") if isinstance(entry.get("health"), dict) else {}
        dates = [
            int(value)
            for value in (entry.get("expires"), health.get("lapse_unix"))
            if isinstance(value, (int, float)) and value > 0
        ]
        return min(dates) if dates else None

    def official_account_state(self, key_id: str) -> str:
        """The registry state; an active account turns draining near its end."""
        entry = self.official_account_entry(key_id)
        state = str(entry.get("state") or "active")
        if state not in OFFICIAL_ACCOUNT_STATES:
            state = "active"
        if state != "active":
            return state
        deadline = self.official_account_deadline(entry)
        if deadline is not None and deadline - time.time() < OFFICIAL_ACCOUNT_DRAIN_DAYS * 86400:
            return "draining"
        return state

    def apply_official_account_states(self) -> None:
        """Push the registry into the pool: who serves, who is held back, who drains."""
        with self.official_registry_lock:
            configured = tuple(getattr(self.cfg, "official_keys_configured", self.cfg.official_keys))
            states = {
                self.client.official_key_id(key): self.official_account_state(
                    self.client.official_key_id(key)
                )
                for key in configured
            }
            teams = {
                key_id
                for key_id, entry in self.official_registry.items()
                if str(entry.get("team") or "")
            }
            serving = tuple(
                key
                for key in configured
                if states[self.client.official_key_id(key)] not in OFFICIAL_ACCOUNT_OUT_OF_SERVICE
                and self.client.official_key_id(key) not in teams
            )
            self.cfg.official_keys = serving
            self.client.official_keys = serving
            self.client.official_reserved = frozenset(
                key_id
                for key_id, state in states.items()
                if state == "spare" or key_id in teams
            )
            self.client.official_draining = frozenset(
                key_id for key_id, state in states.items() if state == "draining"
            )
            gone = {
                key_id
                for key_id, state in states.items()
                if state in OFFICIAL_ACCOUNT_OUT_OF_SERVICE
            }
        if not gone:
            return
        # An account out of service must not stay a holder: the balance gate
        # would keep sending its voices to a key nobody asks any more.
        purged = False
        for voice_id, mirrors in self.client.official_mirror_snapshot().items():
            for key_id in gone & set(mirrors):
                self.client.forget_official_mirror(voice_id, key_id)
                purged = True
        for voice_id, held in self.client.official_voice_holder_snapshot().items():
            for key_id in gone & set(held):
                self.client.forget_official_voice_holder_id(voice_id, key_id)
                purged = True
        if purged:
            self._store_official_mirrors()
            self.invalidate_official_voices()

    def official_account_set(self, key_id: str, **changes) -> dict:
        """Update one registry entry and apply it to the pool.

        An account leaving service hands its exclusive voices to the rescue
        list first: once it is out of the pool nothing else remembers that
        they lived only there.
        """
        before = self.official_account_state(key_id)
        holders = self.client.official_voice_holder_snapshot()
        copy_ids = self.client.official_mirror_ids()
        with self.official_registry_lock:
            entry = dict(self.official_registry.get(key_id) or {})
            entry.update(changes)
            entry["updated_unix"] = int(time.time())
            self.official_registry[key_id] = entry
        after = self.official_account_state(key_id)
        if after in OFFICIAL_ACCOUNT_OUT_OF_SERVICE and before not in OFFICIAL_ACCOUNT_OUT_OF_SERVICE:
            serving = {self.client.official_key_id(key) for key in self.cfg.official_keys} - {key_id}
            index = dict(self.official_voice_index)
            rescue: list[str] = []
            lost: list[dict] = []
            for voice_id, held in sorted(holders.items()):
                if key_id not in held or voice_id in copy_ids or serving & set(held):
                    continue
                category = str((index.get(voice_id) or {}).get("category") or "")
                if category == "premade":
                    continue
                if category in ("cloned", "generated") or self.official_clone_bundle(voice_id):
                    rescue.append(voice_id)
                else:
                    lost.append({"voice_id": voice_id, "reason": category or "unknown"})
            with self.official_registry_lock:
                entry = self.official_registry[key_id]
                entry["rescue"] = sorted(set(entry.get("rescue") or []) | set(rescue))
                known = {item.get("voice_id") for item in entry.get("lost") or []}
                entry["lost"] = [
                    *(entry.get("lost") or []),
                    *(item for item in lost if item["voice_id"] not in known),
                ]
            LOG.warning(
                "official account %s left the pool state=%s rescue=%d lost=%d",
                key_id[:8],
                after,
                len(rescue),
                len(lost),
            )
        elif after not in OFFICIAL_ACCOUNT_OUT_OF_SERVICE:
            with self.official_registry_lock:
                self.official_registry[key_id].pop("rescue", None)
            if before in OFFICIAL_ACCOUNT_OUT_OF_SERVICE:
                # Its voices were purged from the holder map when it left.
                # Rebuild the catalogue now instead of hiding them for a TTL.
                self.invalidate_official_voices()
        self._store_official_registry()
        self.apply_official_account_states()
        return self.official_account_entry(key_id)

    def official_move_target(self, team: str) -> str | None:
        """Where a voice moving off an account goes: its team, the pool, a spare."""
        groups: dict[str, list[str]] = {"team": [], "public": [], "spare": []}
        candidates = (
            [
                key
                for key in getattr(self.cfg, "official_keys_configured", self.cfg.official_keys)
                if self.client.official_key_available(key)
            ]
            if team
            else self.client.official_keys_available()
        )
        for key in candidates:
            key_id = self.client.official_key_id(key)
            state = self.official_account_state(key_id)
            owner = str(self.official_account_entry(key_id).get("team") or "")
            if state == "spare":
                groups["spare"].append(key)
            elif state != "active":
                continue
            elif team and owner == team:
                groups["team"].append(key)
            elif not owner:
                groups["public"].append(key)
        for group in (("team",) if team else ("public", "spare")):
            keys = groups[group]
            target = self.official_copy_target(keys, 0)
            if target is None:
                continue
            if group == "spare":
                # A spare that takes a voice is in service from now on.
                key_id = self.client.official_key_id(target)
                with self.official_registry_lock:
                    entry = self.official_account_entry(key_id)
                    if self.official_account_state(key_id) != "spare" or str(entry.get("team") or ""):
                        continue
                    self.official_account_set(key_id, state="active", team=team)
                    LOG.info("official spare account %s promoted team=%s", key_id[:8], team or "-")
            return target
        return None

    def official_account_rescue(self) -> list[dict]:
        """Rebuild the voices of accounts that left the pool from their kept takes."""
        with self.official_registry_lock:
            pending = [
                (key_id, list(entry.get("rescue") or []), str(entry.get("team") or ""))
                for key_id, entry in self.official_registry.items()
                if entry.get("rescue")
            ]
        results: list[dict] = []
        for key_id, voices, team in pending:
            left: list[str] = []
            lost: list[dict] = []
            for voice_id in voices:
                outcome = self.official_rescue_voice(voice_id, team)
                results.append({"voice_id": voice_id, "from": key_id[:8], **outcome})
                if outcome["status"] == "no_bundle":
                    lost.append({"voice_id": voice_id, "reason": "no_bundle"})
                elif outcome["status"] not in ("rescued", "held"):
                    left.append(voice_id)
            with self.official_registry_lock:
                entry = self.official_registry[key_id]
                entry["rescue"] = left
                entry["lost"] = [*(entry.get("lost") or []), *lost]
            self._store_official_registry()
        return results

    def official_rescue_voice(self, voice_id: str, team: str) -> dict:
        """Rebuild one voice whose every account left the pool."""
        serving = {self.client.official_key_id(key) for key in self.client.official_keys_available()}
        if serving & set(self.client.official_voice_holders_of(voice_id) or ()):
            return {"status": "held"}
        directory = self.official_clone_bundle(voice_id)
        if directory is None:
            return {"status": "no_bundle"}
        try:
            samples, meta = self.official_clone_samples(directory)
        except OfficialCloneError as exc:
            return {"status": "failed", "error": str(exc)}
        if not samples:
            return {"status": "no_bundle"}
        target = self.official_move_target(team)
        if target is None:
            return {"status": "no_room"}
        name = self.official_clone_name(meta.get("name") or voice_id)
        try:
            new_id, verdict = self.official_voice_add_checked(name, samples, target, directory)
        except OfficialAPIError as exc:
            LOG.warning("official rescue failed voice=%s status=%s", voice_id, exc.status or "transport")
            return {"status": "failed", "error": f"status {exc.status or 'transport'}"}
        target_id = self.client.official_key_id(target)
        self.official_voiceprint_note(
            directory,
            {"kind": "rescue", "voice_id": new_id, "key_id": target_id[:8], "at": int(time.time()), **verdict},
        )
        self.client.remember_official_mirror(voice_id, target, new_id)
        self._store_official_mirrors()
        self.invalidate_official_voices(voice_id)
        LOG.info("official rescue voice=%s key=%s verdict=%s", voice_id, target_id[:8], verdict["status"])
        return {"status": "rescued", "copy": new_id, "key_id": target_id[:8], "voiceprint": verdict["status"]}

    def official_account_drain(self) -> list[dict]:
        """Copy the voices only draining accounts hold onto an account that stays.

        The old account keeps its voice and keeps answering until it lapses;
        the copy takes the traffic because the balance gate ranks draining
        accounts last. A copy that fails the voiceprint is retried on later
        sweeps, and the closest one is accepted once time or retries run out.
        """
        if not self.client.official_draining:
            return []
        self.invalidate_official_voices()
        index, error = self.official_voice_map()
        if error is not None:
            return []
        copy_ids = self.client.official_mirror_ids()
        serving = {self.client.official_key_id(key): key for key in self.client.official_keys_available()}
        results: list[dict] = []
        for voice_id, voice in sorted(index.items()):
            if len(results) >= OFFICIAL_ACCOUNT_DRAIN_BATCH:
                break
            if voice_id in copy_ids or voice.get("category") not in ("cloned", "generated"):
                continue
            held = [
                key_id
                for key_id in sorted(self.client.official_voice_holders_of(voice_id) or ())
                if key_id in serving
            ]
            if not held or any(key_id not in self.client.official_draining for key_id in held):
                continue
            target = self.official_move_target(str(self.official_account_entry(held[0]).get("team") or ""))
            if target is None:
                results.append({"voice_id": voice_id, "status": "no_room"})
                continue
            directory = self.official_clone_bundle(voice_id)
            try:
                name, samples = self._official_mirror_samples(voice_id, [serving[key_id] for key_id in held])
                new_id, verdict = self.official_voice_add_checked(name, samples, target, directory)
            except OfficialAPIError as exc:
                LOG.warning("official drain failed voice=%s status=%s", voice_id, exc.status or "transport")
                results.append({"voice_id": voice_id, "status": "failed"})
                continue
            if verdict["status"] == "review":
                misses = self.official_drain_misses.get(voice_id, 0) + 1
                deadline = min(
                    self.official_account_deadline(self.official_account_entry(key_id)) or 2**62
                    for key_id in held
                )
                urgent = deadline - time.time() < OFFICIAL_ACCOUNT_DRAIN_URGENT
                if misses <= OFFICIAL_ACCOUNT_DRAIN_RETRIES and not urgent:
                    self.official_drain_misses[voice_id] = misses
                    self.official_voice_discard(new_id)
                    results.append({"voice_id": voice_id, "status": "retry", "score": verdict.get("score")})
                    continue
            self.official_drain_misses.pop(voice_id, None)
            target_id = self.client.official_key_id(target)
            self.official_voiceprint_note(
                directory,
                {"kind": "drain", "voice_id": new_id, "key_id": target_id[:8], "at": int(time.time()), **verdict},
            )
            self.client.remember_official_mirror(voice_id, target, new_id)
            self._store_official_mirrors()
            self.invalidate_official_voices(voice_id)
            LOG.info("official drain voice=%s key=%s verdict=%s", voice_id, target_id[:8], verdict["status"])
            results.append(
                {"voice_id": voice_id, "status": "drained", "key_id": target_id[:8], "voiceprint": verdict["status"]}
            )
        return results

    def official_account_probe(self, key: str) -> dict:
        """Ask the provider whether the account still serves, and until when.

        A refusal or a lapsed plan is a strike; two in a row mark the account
        dead. A timeout or a provider error says nothing about the account and
        leaves the last answer standing.
        """
        key_id = self.client.official_key_id(key)
        now = int(time.time())
        try:
            payload = self.client.official_subscription(key, key_only=True)
        except OfficialAPIError as exc:
            if exc.status not in (401, 403):
                return dict(self.official_account_entry(key_id).get("health") or {})
            payload = None
            refusal = f"status {exc.status}"
        else:
            refusal = ""
        health: dict = {"checked_unix": now}
        if payload is not None:
            status = str(payload.get("status") or "")
            tier = str(payload.get("tier") or "")
            invoice = payload.get("next_invoice") if isinstance(payload.get("next_invoice"), dict) else {}
            health.update(
                {
                    "tier": tier,
                    "status": status,
                    "voice_limit": payload.get("voice_limit"),
                    "character_limit": payload.get("character_limit"),
                    "can_clone": payload.get("can_use_instant_voice_cloning") is not False,
                }
            )
            if tier == "free":
                refusal = "free tier"
            elif status in ("canceled", "unpaid", "incomplete_expired"):
                refusal = f"subscription {status}"
            # Cloning permission is not a proxy for every voice type's speech
            # permission. Keep the account available for what its plan still
            # permits and block only new placement.
            # A renewal that is due is normal billing, not a lapse; an unpaid
            # invoice or a status other than active is.
            if status and status not in ("active", "trialing"):
                health["lapse_unix"] = now
            elif payload.get("has_open_invoices") and invoice.get("next_payment_attempt_unix"):
                health["lapse_unix"] = int(invoice["next_payment_attempt_unix"])
        strikes = self.official_strikes.get(key_id, 0) + 1 if refusal else 0
        self.official_strikes[key_id] = strikes
        health["strikes"] = strikes
        if refusal:
            health["error"] = refusal
        changes: dict = {"health": health}
        if strikes >= OFFICIAL_ACCOUNT_DEAD_STRIKES:
            changes.update({"state": "dead", "dead_reason": refusal, "dead_unix": now})
            LOG.warning("official account %s is dead: %s", key_id[:8], refusal)
        self.official_account_set(key_id, **changes)
        return health

    def official_account_sweep(self) -> dict:
        """Probe every account, then rescue and drain; one sweep at a time."""
        if not self.official_sweep_lock.acquire(blocking=False):
            return {"busy": True}
        try:
            accounts = {
                self.client.official_key_id(key)[:8]: self.official_account_probe(key)
                for key in getattr(self.cfg, "official_keys_configured", self.cfg.official_keys)
            }
            self.apply_official_account_states()
            rescued = self.official_account_rescue()
            drained = self.official_account_drain()
            return {
                "checked_at": int(time.time()),
                "accounts": accounts,
                "rescued": rescued,
                "drained": drained,
            }
        finally:
            self.official_sweep_lock.release()

    def official_account_watch(self) -> None:
        """Sweep hourly, and soon after the provider refuses a key."""
        last = 0.0
        while True:
            if self.client.official_refused.wait(self.cfg.official_account_sweep):
                # A burst of refusals is one event; probing faster than this
                # would only strike the account on the same outage twice.
                time.sleep(max(0.0, last + OFFICIAL_ACCOUNT_SWEEP_SPACING - time.time()))
            self.client.official_refused.clear()
            last = time.time()
            try:
                result = self.official_account_sweep()
            except Exception:  # noqa: BLE001 - the watch must outlive one bad sweep
                LOG.exception("official account sweep failed")
                continue
            if result.get("rescued") or result.get("drained"):
                LOG.info(
                    "official account sweep rescued=%d drained=%d",
                    len(result.get("rescued") or []),
                    len(result.get("drained") or []),
                )

    def official_account_report(self) -> dict:
        """Every account the adapter was given, what it holds, and its state."""
        if self.cfg.fish_ready and not self.cfg.official_keys:
            # Fish has no ElevenLabs slot/subscription semantics. Report only
            # local, read-only facts and never echo a provider credential.
            now = time.time()
            rows = []
            for account in self.cfg.fish_accounts:
                resting = (
                    now - self.fish_account_failures.get(account.account_id, 0.0)
                    < FISH_CLONE_RETRY_SECONDS
                )
                voices = sum(
                    1 for entry in self.fish_clones.values()
                    if entry.get("a") == account.account_id
                )
                rows.append(
                    {
                        "account_id": account.account_id[1:9],
                        "label": f"Fish {len(rows) + 1}",
                        "state": "resting" if resting else "active",
                        "clones": voices,
                    }
                )
            return {
                "provider": "fish",
                "accounts": rows,
                "clone_count": len(self.fish_clones),
                "official_error": "",
                "checked_at": int(now),
                "health": {"ok": True, "detail": ""},
                "pool": {
                    "total": len(rows),
                    "available": sum(1 for row in rows if row["state"] == "active"),
                    "resting": sum(1 for row in rows if row["state"] == "resting"),
                },
            }
        index = dict(self.official_voice_index)
        holders = self.client.official_voice_holder_snapshot()
        copy_ids = self.client.official_mirror_ids()
        serving = {self.client.official_key_id(key): key for key in self.cfg.official_keys}
        configured = {
            self.client.official_key_id(key): key
            for key in getattr(self.cfg, "official_keys_configured", self.cfg.official_keys)
        }
        rows = []
        for key_id, key in configured.items():
            entry = self.official_account_entry(key_id)
            held = [
                voice_id
                for voice_id, keys in holders.items()
                if key_id in keys
                and voice_id not in copy_ids
                and (index.get(voice_id) or {}).get("category") != "premade"
            ]
            effective = self.official_account_state(key_id)
            row = {
                "key_id": key_id[:8],
                "label": entry.get("label") or "",
                "state": entry.get("state") or "active",
                "effective": effective,
                "expires": entry.get("expires"),
                "team": entry.get("team") or "",
                "note": entry.get("note") or "",
                "health": entry.get("health") or {},
                "voices": len(held),
                "exclusive": sum(
                    1 for voice_id in held if not set(holders[voice_id]) & set(serving) - {key_id}
                ),
                "rescue": entry.get("rescue") or [],
                "lost": entry.get("lost") or [],
            }
            if effective in ("active", "draining") and self.client.official_key_available(key):
                slots = self.client.official_voice_slots(key)
                account = self.official_account(key)
                row["slots"] = None if slots is None else {"used": slots[0], "limit": slots[1]}
                row["remaining"] = (
                    None
                    if account is None or account["limit"] <= 0
                    else account["limit"] - account["used"]
                )
            rows.append(row)
        return {"accounts": rows}

    def official_account_ref(self, ref: str) -> str:
        """The full key id behind the 8-character id the report shows."""
        ref = str(ref or "").strip().lower()
        matches = {
            self.client.official_key_id(key)
            for key in getattr(self.cfg, "official_keys_configured", self.cfg.official_keys)
            if self.client.official_key_id(key).startswith(ref)
        }
        if not re.fullmatch(r"[0-9a-f]{8,16}", ref) or len(matches) != 1:
            raise OfficialAPIError(404, detail="unknown account")
        return matches.pop()

    def official_account_update(self, ref: str, payload: dict) -> dict:
        key_id = self.official_account_ref(ref)
        changes: dict = {}
        if "label" in payload:
            changes["label"] = str(payload.get("label") or "").strip()[:64]
        if "note" in payload:
            changes["note"] = str(payload.get("note") or "").strip()[:200]
        if "team" in payload:
            team = str(payload.get("team") or "").strip()
            if team and not OFFICIAL_TEAM_RE.fullmatch(team):
                raise ValueError("invalid team")
            changes["team"] = team
        if "expires" in payload:
            changes["expires"] = official_expiry_unix(payload.get("expires"))
        if "state" in payload:
            state = str(payload.get("state") or "")
            if state not in OFFICIAL_ACCOUNT_STATES:
                raise ValueError("state must be one of " + ", ".join(OFFICIAL_ACCOUNT_STATES))
            changes["state"] = state
            if state not in OFFICIAL_ACCOUNT_OUT_OF_SERVICE:
                self.official_strikes.pop(key_id, None)
        if not changes:
            raise ValueError("nothing to change")
        self.official_account_set(key_id, **changes)
        return next(
            row for row in self.official_account_report()["accounts"] if row["key_id"] == key_id[:8]
        )

    def official_account_claim(self, payload: dict) -> dict:
        """Bind an account to a voice package: the one it has, else a spare.

        With no spare left the package stays pending. Cancelled packages
        cannot reclaim an account, including after a delayed request or restart.
        """
        team = str(payload.get("team") or "").strip()
        if not team or not OFFICIAL_TEAM_RE.fullmatch(team):
            raise ValueError("invalid team")
        configured = tuple(getattr(self.cfg, "official_keys_configured", self.cfg.official_keys))
        known = sorted({self.client.official_key_id(key) for key in configured})
        with self.official_registry_lock:
            if team in self.official_cancelled_teams:
                raise OfficialAPIError(409, detail="This package was cancelled")
            for key_id in known:
                entry = self.official_account_entry(key_id)
                if str(entry.get("team") or "") == team and self.official_account_state(key_id) == "active":
                    # A previous attempt may have reserved it in memory while
                    # persistence failed. Retry the write before acknowledging.
                    self._store_official_registry(required=True)
                    return {"team": team, "key_id": key_id[:8], "claimed": False}
                    return {"team": team, "key_id": key_id[:8], "claimed": False}
            for key_id in known:
                entry = self.official_account_entry(key_id)
                if self.official_account_state(key_id) == "spare" and not str(entry.get("team") or ""):
                    entry.update(state="active", team=team, updated_unix=int(time.time()))
                    self.official_registry[key_id] = entry
                    # Keep an uncertain allocation reserved until the caller
                    # retries or cancels it, even if its durable write fails.
                    self.apply_official_account_states()
                    self._store_official_registry(required=True)
                    LOG.info("official spare account %s claimed team=%s", key_id[:8], team)
                    return {"team": team, "key_id": key_id[:8], "claimed": True}
        return {"team": team, "key_id": None, "claimed": False}

    def official_account_invite(self, payload: dict) -> dict:
        """Invite a package member's own account into the package workspace.

        The invitation is sent with the key of the account bound to the team,
        so it only works while that account is in service. A 400 saying the
        address is already in the workspace is reported as `already_member`,
        not as a failure: the member can safely press the button again after a
        lost answer.
        """
        team = str(payload.get("team") or "").strip()
        if not team or not OFFICIAL_TEAM_RE.fullmatch(team):
            raise ValueError("invalid team")
        email = str(payload.get("email") or "").strip().lower()
        if len(email) > 254 or not OFFICIAL_EMAIL_RE.fullmatch(email):
            raise ValueError("invalid email")
        configured = tuple(getattr(self.cfg, "official_keys_configured", self.cfg.official_keys))
        with self.official_registry_lock:
            bound = [
                key
                for key in configured
                if str(self.official_account_entry(self.client.official_key_id(key)).get("team") or "") == team
                and self.official_account_state(self.client.official_key_id(key)) in ("active", "draining")
            ]
        if not bound:
            raise OfficialAPIError(409, detail="package account is not ready")
        try:
            self.client.official_workspace_invite(email, key=bound[0])
        except OfficialAPIError as exc:
            # The invite endpoint documents 400 as "already in the workspace";
            # the address was validated locally and no seat options are sent.
            if exc.status == 400:
                return {"team": team, "email": email, "status": "already_member"}
            raise
        LOG.info("workspace invite sent for team=%s", team)
        return {"team": team, "email": email, "status": "invited"}

    def official_account_revoke_invite(self, payload: dict) -> dict:
        """End every outside invitation before a package account is released."""
        team = str(payload.get("team") or "").strip()
        email = str(payload.get("email") or "").strip().lower()
        if not team or not OFFICIAL_TEAM_RE.fullmatch(team):
            raise ValueError("invalid team")
        if len(email) > 254 or not OFFICIAL_EMAIL_RE.fullmatch(email):
            raise ValueError("invalid email")
        configured = tuple(getattr(self.cfg, "official_keys_configured", self.cfg.official_keys))
        with self.official_registry_lock:
            bound = [
                key for key in configured
                if str(self.official_account_entry(self.client.official_key_id(key)).get("team") or "") == team
                and self.official_account_state(self.client.official_key_id(key)) in ("active", "draining")
            ]
        if not bound:
            # Settlement is idempotent: no bound account means there is no
            # workspace access left to revoke (including after a lost claim).
            return {"team": team, "email": email, "status": "revoked"}
        self.client.official_workspace_revoke(email, key=bound[0])
        LOG.info("workspace access revoked for team=%s", team)
        return {"team": team, "email": email, "status": "revoked"}

    def official_account_release(self, payload: dict) -> dict:
        """Release a package's accounts, durably rejecting claims if cancelled."""
        team = str(payload.get("team") or "").strip()
        if not team or not OFFICIAL_TEAM_RE.fullmatch(team):
            raise ValueError("invalid team")
        cancelled = payload.get("cancelled", False)
        if not isinstance(cancelled, bool):
            raise ValueError("cancelled must be a boolean")
        with self.official_registry_lock:
            bound = {
                key_id: dict(entry)
                for key_id, entry in self.official_registry.items()
                if str(entry.get("team") or "") == team
            }
            if cancelled:
                self.official_cancelled_teams.setdefault(team, int(time.time()))
            for key_id, entry in bound.items():
                self.official_registry[key_id] = {**entry, "team": "", "updated_unix": int(time.time())}
            try:
                # Tombstone and ownership changes are one durable record. A
                # late claim sees either this cancellation or its prior owner.
                self._store_official_registry(required=True)
            except OfficialAPIError:
                self.official_registry.update(bound)
                raise
            self.apply_official_account_states()
            for key_id in sorted(bound):
                LOG.info("official account %s released team=%s", key_id[:8], team)
            return {"team": team, "released": [key_id[:8] for key_id in sorted(bound)]}

    def official_account_add(self, payload: dict) -> dict:
        """Add a bought account to the pool and to the keys file.

        The key is checked against the provider first and is never echoed
        back or logged; the caller learns its 8-character id.
        """
        key = str(payload.get("key") or "").strip()
        if not OFFICIAL_KEY_RE.fullmatch(key):
            raise ValueError("invalid key")
        key_id = self.client.official_key_id(key)
        configured = tuple(getattr(self.cfg, "official_keys_configured", self.cfg.official_keys))
        if key in configured:
            return {"key_id": key_id[:8], "added": False}
        path = self.cfg.official_keys_file
        if not path:
            raise OfficialAPIError(409, detail="ELEVENLABS_API_KEYS_FILE is not configured")
        team = str(payload.get("team") or "").strip()
        if team and not OFFICIAL_TEAM_RE.fullmatch(team):
            raise ValueError("invalid team")
        state = str(payload.get("state") or "active")
        if state not in ("spare", "active"):
            raise ValueError("a new account is spare or active")
        expires = official_expiry_unix(payload.get("expires")) if payload.get("expires") else None
        try:
            subscription = self.client.official_subscription(key, key_only=True)
        except OfficialAPIError as exc:
            raise OfficialAPIError(
                400, detail=f"the provider refused the key (status {exc.status or 'transport'})"
            ) from None
        if subscription.get("can_use_instant_voice_cloning") is False:
            raise OfficialAPIError(400, detail="this plan cannot clone voices")
        target = Path(path)
        try:
            try:
                existing = target.read_text(encoding="utf-8")
            except FileNotFoundError:
                existing = ""
            if existing and not existing.endswith("\n"):
                existing += "\n"
            tmp = target.with_name(target.name + ".tmp")
            descriptor = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(descriptor, "w", encoding="utf-8") as stream:
                stream.write(existing + key + "\n")
            os.replace(tmp, target)
        except OSError as exc:
            LOG.warning("official keys file write failed: %s", exc.strerror)
            raise OfficialAPIError(409, detail="the keys file could not be written") from None
        self.cfg.official_keys_configured = (*configured, key)
        self.official_account_set(
            key_id,
            label=str(payload.get("label") or "").strip()[:64],
            expires=expires,
            state=state,
            team=team,
            added_unix=int(time.time()),
        )
        LOG.info("official account %s added state=%s team=%s", key_id[:8], state, team or "-")
        return {
            "key_id": key_id[:8],
            "added": True,
            "tier": str(subscription.get("tier") or ""),
            "voice_limit": subscription.get("voice_limit"),
            "character_limit": subscription.get("character_limit"),
        }

    def official_package_key(self, key_id: str, team: str) -> str:
        """Return only the account assigned to this package, never a fallback."""
        if not OFFICIAL_TEAM_RE.fullmatch(team or "") or not re.fullmatch(
            r"[0-9a-f]{8}", key_id or ""
        ):
            raise OfficialAPIError(503, detail="package account is not ready")
        for key in getattr(self.cfg, "official_keys_configured", self.cfg.official_keys):
            full_id = self.client.official_key_id(key)
            if not full_id.startswith(key_id):
                continue
            entry = self.official_account_entry(full_id)
            if str(entry.get("team") or "") != team:
                raise OfficialAPIError(503, detail="package account is not assigned")
            if self.official_account_state(full_id) not in ("active", "draining"):
                raise OfficialAPIError(503, detail="package account is unavailable")
            if not self.client.official_key_available(key):
                raise OfficialAPIError(503, detail="package account is unavailable")
            return key
        raise OfficialAPIError(503, detail="package account is not ready")

    def official_clone_key(self, team: str = "") -> str | None:
        """The account a new clone should land on, or None to round-robin.

        A clone costs one voice slot and is then spoken with the credits of
        the account that holds it, so it belongs where there is room and, of
        those accounts, the one with the most credit left. An account whose
        slot count cannot be read goes behind the measured ones; with no room
        anywhere the pool round-robins exactly as before.

        A voice package's clones stay on the package's assigned account. If
        that account has no room or is not bound, creation fails closed.
        """
        if team:
            own = self._official_clone_rank(team)
            if own is None:
                raise OfficialAPIError(503, detail="package account has no clone slot")
            return own
        return self._official_clone_rank("")

    def _official_clone_rank(self, team: str) -> str | None:
        ranked: list[tuple[int, str]] = []
        spare: str | None = None
        candidates = (
            getattr(self.cfg, "official_keys_configured", self.cfg.official_keys)
            if team
            else self.client.official_keys_available()
        )
        for key in candidates:
            if not self.client.official_key_available(key):
                continue
            key_id = self.client.official_key_id(key)
            health = self.official_account_entry(key_id).get("health") or {}
            if health.get("can_clone") is False:
                continue
            if team:
                if (
                    str(self.official_account_entry(key_id).get("team") or "") != team
                    or self.official_account_state(key_id) != "active"
                ):
                    continue
            elif not self.official_placeable(key):
                continue
            slots = self.client.official_voice_slots(key)
            if slots is None:
                spare = spare or key
                continue
            # Clones may take the last free slot: the reserve exists to keep
            # curation and mirroring away from the room clones need.
            if slots[0] >= slots[1]:
                continue
            account = self.official_account(key)
            remaining = (
                0
                if account is None or account["limit"] <= 0
                else account["limit"] - account["used"]
            )
            ranked.append((remaining, key))
        if not ranked:
            return spare
        ranked.sort(key=lambda item: item[0], reverse=True)
        return ranked[0][1]

    def official_clone_create(
        self, name, filename: str, content_type: str, sample: bytes, labels=None, team: str = ""
    ) -> dict:
        name = self.official_clone_name(name)
        if not sample:
            raise OfficialCloneError(400, "bad_request", "audio body is required")
        cleaned = {
            str(k): str(v)
            for k, v in (labels or {}).items()
            if str(k) and str(v).strip()
        }
        filename = "".join(
            char for char in str(filename or "") if ord(char) >= 32
        )[:200] or "sample"
        media_type = (content_type or "").split(";", 1)[0].strip().lower()
        if not re.fullmatch(r"(audio|video)/[a-z0-9.+-]{1,64}", media_type):
            media_type = "application/octet-stream"
        fish_only = self.cfg.fish_ready and not self.cfg.official_keys
        if team and fish_only:
            raise OfficialCloneError(503, "upstream_error", "套餐专属官方账号还没分配好")
        key = None if fish_only else self.official_clone_key(team)
        self.official_clone_admit(key)
        root = self.cfg.official_clone_dir
        # Write the sample before spending an edit: a full disk discovered
        # after the upload would leave a clone that can never be restored.
        try:
            root.mkdir(parents=True, exist_ok=True)
            staging = Path(tempfile.mkdtemp(prefix=".tmp-", dir=root))
        except OSError as exc:
            LOG.warning("official clone staging failed: %s", exc)
            raise OfficialCloneError(
                502, "upstream_error", "official clone sample could not be stored"
            ) from None
        try:
            (staging / "sample.bin").write_bytes(sample)
            (staging / "samples").mkdir()
            (staging / "samples" / "01.bin").write_bytes(sample)
            (staging / "meta.json").write_text(
                json.dumps(
                    {
                        "name": name,
                        "filename": filename,
                        "content_type": media_type,
                        "created_unix": int(time.time()),
                        "labels": cleaned,
                        "samples": [
                            {
                                "file": "01.bin",
                                "filename": filename,
                                "content_type": media_type,
                            }
                        ],
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
            )
        except OSError as exc:
            shutil.rmtree(staging, ignore_errors=True)
            LOG.warning("official clone sample write failed: %s", exc)
            raise OfficialCloneError(
                502, "upstream_error", "official clone sample could not be stored"
            ) from None
        fish_cleanup = None
        try:
            if fish_only:
                voice_id = "a" + uuid.uuid4().hex[:16]
                fish_sample = sample
                if fish_sample[4:8] == b"ftyp":
                    fish_sample = self._fish_convert_sample(voice_id, fish_sample)
                    if not fish_sample:
                        raise OfficialCloneError(
                            502, "upstream_error", "录音转换失败，请换 MP3/WAV/M4A 再试"
                        )
                account = self._fish_pick_account()
                if account is None:
                    raise OfficialCloneError(
                        503, "upstream_error", "Fish 官方通道暂时不可用"
                    )
                try:
                    reference_id, languages = self.client.fish_clone(
                        account, voice_id, fish_sample, cleaned, title=name
                    )
                except FishAPIError as exc:
                    raise OfficialCloneError(
                        502, "upstream_error", "Fish 克隆提交失败，请稍后再试"
                    ) from exc
                except ValueError as exc:
                    raise OfficialCloneError(400, "bad_request", str(exc)) from exc
                fish_cleanup = (account, reference_id)
                tags = fish_voice_tags(cleaned, languages)
                if tags:
                    try:
                        self.client.fish_update_tags(account, reference_id, tags, title=name)
                    except FishAPIError as exc:
                        LOG.warning(
                            "fish clone tags failed voice=%s account=%s status=%s",
                            voice_id,
                            account.account_id,
                            exc.status or "transport",
                        )
                with self.fish_lock:
                    self.fish_clones[voice_id] = {
                        "a": account.account_id,
                        "r": reference_id,
                        "t": tags,
                    }
                    self._save_fish_clones()
            else:
                voice_id = self.client.official_voice_add(
                    name, [(filename, media_type, sample)], key
                )
                if key:
                    self.client.remember_official_voice_holder(voice_id, key)
                # Labels are display metadata from the site (language/gender/accent).
                # They never shape the voice, so a rejected edit must not fail a
                # clone that already exists upstream.
                if cleaned and key:
                    try:
                        self.client.official_voice_labels(voice_id, name, cleaned, key)
                    except (OfficialAPIError, RuntimeError) as exc:
                        LOG.warning(
                            "official clone labels failed voice=%s: %s", voice_id, exc
                        )
        except BaseException:
            if fish_cleanup is not None:
                account, reference_id = fish_cleanup
                try:
                    self.client.fish_delete(account, reference_id)
                except FishAPIError:
                    pass
                with self.fish_lock:
                    self.fish_clones.pop(voice_id, None)
                    self._save_fish_clones()
            shutil.rmtree(staging, ignore_errors=True)
            raise
        target = root / voice_id
        try:
            if target.exists():
                shutil.rmtree(target)
            staging.rename(target)
        except OSError as exc:
            shutil.rmtree(staging, ignore_errors=True)
            LOG.warning("official clone sample rename failed voice=%s: %s", voice_id, exc)
            # Without its sample the clone could never come back after a stow,
            # so take it back instead of handing out a half-kept voice.
            try:
                if fish_cleanup is not None:
                    account, reference_id = fish_cleanup
                    self.client.fish_delete(account, reference_id)
                else:
                    self.client.official_voice_delete(voice_id)
            except (OfficialAPIError, FishAPIError) as delete_exc:
                LOG.warning(
                    "official clone rollback failed voice=%s status=%s",
                    voice_id,
                    getattr(delete_exc, "status", "transport"),
                )
            self.invalidate_official_voices(voice_id)
            raise OfficialCloneError(
                502, "upstream_error", "official clone sample could not be stored"
            ) from None
        self.invalidate_official_voices()
        LOG.info("official clone created voice=%s bytes=%d", voice_id, len(sample))
        if not fish_only:
            self.official_fingerprint_later(voice_id)
        return {"voice_id": voice_id, "name": name}

    def official_clone_restore(self, site_id: str, name="", team: str = "") -> dict:
        directory = self.official_clone_path(site_id)
        samples, meta = self.official_clone_samples(directory)
        if not samples:
            raise OfficialCloneError(404, "sample_missing", "录音不在了，无法重建")
        name = self.official_clone_name(name or meta.get("name"))
        if team and self.cfg.fish_ready and not self.cfg.official_keys:
            raise OfficialCloneError(503, "upstream_error", "套餐专属官方账号还没分配好")
        if self.cfg.fish_ready and not self.cfg.official_keys:
            filename, media_type, sample = samples[0]
            if sample[4:8] == b"ftyp":
                sample = self._fish_convert_sample(site_id, sample)
                if not sample:
                    raise OfficialCloneError(
                        502, "upstream_error", "录音转换失败，无法启用"
                    )
            account = self._fish_pick_account()
            if account is None:
                raise OfficialCloneError(
                    503, "upstream_error", "Fish 官方通道暂时不可用"
                )
            labels = self.official_clone_labels(site_id, directory)
            try:
                reference_id, languages = self.client.fish_clone(
                    account, site_id, sample, labels, title=name
                )
            except FishAPIError as exc:
                raise OfficialCloneError(
                    502, "upstream_error", "Fish 克隆提交失败，请稍后再试"
                ) from exc
            except ValueError as exc:
                raise OfficialCloneError(400, "bad_request", str(exc)) from exc
            tags = fish_voice_tags(labels, languages)
            if tags:
                try:
                    self.client.fish_update_tags(account, reference_id, tags, title=name)
                except FishAPIError as exc:
                    LOG.warning(
                        "fish restore tags failed voice=%s account=%s status=%s",
                        site_id,
                        account.account_id,
                        exc.status or "transport",
                    )
            with self.fish_lock:
                self.fish_clones[site_id] = {
                    "a": account.account_id,
                    "r": reference_id,
                    "t": tags,
                }
                self._save_fish_clones()
            meta["upstream_voice_id"] = site_id
            try:
                (directory / "meta.json").write_text(
                    json.dumps(meta, ensure_ascii=False), "utf-8"
                )
            except OSError as exc:
                LOG.warning("official clone meta write failed site=%s: %s", site_id, exc)
            self.invalidate_official_voices()
            LOG.info("official clone restored on Fish site=%s", site_id)
            return {"voice_id": site_id, "voiceprint": {"status": "fish"}}
        key = self.official_clone_key(team)
        self.official_clone_admit(key)
        voice_id, verdict = self.official_voice_add_checked(name, samples, key, directory)
        if key:
            self.client.remember_official_voice_holder(voice_id, key)
        self.official_voiceprint_note(
            directory,
            {"kind": "restore", "voice_id": voice_id, "at": int(time.time()), **verdict},
        )
        # Mirrors and migrations look the takes up by the id the account now
        # answers to; without this they would download worse copies instead.
        meta["upstream_voice_id"] = voice_id
        try:
            (directory / "meta.json").write_text(
                json.dumps(meta, ensure_ascii=False), "utf-8"
            )
        except OSError as exc:
            LOG.warning("official clone meta write failed voice=%s: %s", site_id, exc)
        self.invalidate_official_voices()
        LOG.info(
            "official clone restored site=%s voice=%s takes=%d voiceprint=%s",
            site_id,
            voice_id,
            len(samples),
            verdict["status"],
        )
        # A voice stowed before voiceprints existed is first heard now; this
        # rebuild from the original takes becomes the bar for the next one.
        if verdict.get("reason") == "no voiceprint recorded":
            self.official_fingerprint_later(site_id, voice_id)
        return {"voice_id": voice_id, "voiceprint": verdict}

    def official_clone_keep(self, site_id: str, upstream_voice_id: str = "") -> dict:
        """Keep the takes of a voice that has no kept bundle yet.

        Every voice must be rebuildable from this machine: an account can be
        banned or lapse at any moment, and a voice without kept takes would be
        gone with it. Clones uploaded here are kept at creation; this covers
        Voice Design voices, clones made on the provider's own site, and the
        restored clones whose bundle does not know its upstream id yet. An
        existing bundle is never replaced — the original upload beats any
        download.
        """
        directory = self.official_clone_path(site_id)
        upstream = str(upstream_voice_id or "").strip() or site_id
        if not VOICE_ID_RE.fullmatch(upstream):
            raise OfficialCloneError(400, "bad_request", "invalid upstream_voice_id")
        if self.official_clone_has_sample(directory):
            if upstream == site_id:
                return {"voice_id": site_id, "kept": False}
            meta_path = directory / "meta.json"
            try:
                meta = json.loads(meta_path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                meta = {}
            if not isinstance(meta, dict):
                meta = {}
            if meta.get("upstream_voice_id") == upstream:
                return {"voice_id": site_id, "kept": False}
            meta["upstream_voice_id"] = upstream
            try:
                meta_path.write_text(json.dumps(meta, ensure_ascii=False), "utf-8")
            except OSError as exc:
                LOG.warning("official clone meta write failed voice=%s: %s", site_id, exc)
                raise OfficialCloneError(
                    502, "upstream_error", "official clone sample could not be stored"
                ) from None
            return {"voice_id": site_id, "kept": False, "linked": upstream}
        if self.cfg.fish_ready and not self.cfg.official_keys:
            return {"voice_id": site_id, "kept": False, "provider": "fish"}
        holders = self.client.official_voice_holders_of(upstream)
        if not holders:
            self.invalidate_official_voices()
            self.official_voice_map()
            holders = self.client.official_voice_holders_of(upstream) or frozenset()
        available = self.client.official_keys_available()
        source_keys = [
            key for key in available if self.client.official_key_id(key) in holders
        ] or available
        name, takes = self.official_upstream_takes(upstream, source_keys)
        root = self.cfg.official_clone_dir
        try:
            root.mkdir(parents=True, exist_ok=True)
            staging = Path(tempfile.mkdtemp(prefix=".tmp-", dir=root))
        except OSError as exc:
            LOG.warning("official clone staging failed: %s", exc)
            raise OfficialCloneError(
                502, "upstream_error", "official clone sample could not be stored"
            ) from None
        entries = []
        try:
            (staging / "samples").mkdir()
            for number, (sample, audio) in enumerate(takes, start=1):
                file_name = f"{number:02d}.bin"
                (staging / "samples" / file_name).write_bytes(audio)
                if number == 1:
                    (staging / "sample.bin").write_bytes(audio)
                entries.append(
                    {
                        "file": file_name,
                        "filename": str(sample.get("file_name") or file_name),
                        "content_type": str(sample.get("mime_type") or "audio/mpeg"),
                        "md5": hashlib.md5(audio).hexdigest(),
                        "upstream_hash": str(sample.get("hash") or ""),
                        "upstream_size": sample.get("size_bytes"),
                    }
                )
            (staging / "meta.json").write_text(
                json.dumps(
                    {
                        "name": name,
                        "filename": entries[0]["filename"],
                        "content_type": entries[0]["content_type"],
                        "created_unix": int(time.time()),
                        "upstream_voice_id": upstream,
                        # Downloads, not the uploaded files: see
                        # official_upstream_takes.
                        "source": "download",
                        "samples": entries,
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
            )
            if self.official_clone_has_sample(directory):
                # Kept by a concurrent call while this one downloaded.
                shutil.rmtree(staging, ignore_errors=True)
                return {"voice_id": site_id, "kept": False}
            if directory.exists():
                shutil.rmtree(directory)
            staging.rename(directory)
        except OSError as exc:
            shutil.rmtree(staging, ignore_errors=True)
            LOG.warning("official clone keep failed voice=%s: %s", site_id, exc)
            raise OfficialCloneError(
                502, "upstream_error", "official clone sample could not be stored"
            ) from None
        LOG.info(
            "official clone kept site=%s voice=%s takes=%d",
            site_id,
            upstream,
            len(entries),
        )
        return {"voice_id": site_id, "kept": True, "takes": len(entries)}

    def official_clone_keep_all(self, pairs=None) -> dict:
        """Keep every voice that has no bundle yet; the nightly safety net.

        Without pairs it walks the accounts' own instant clones and Voice
        Design voices, skipping mirror copies and anything already kept under
        either id. The gateway passes explicit site/upstream pairs to link the
        restored clones that predate `upstream_voice_id` in the meta.
        """
        if pairs is None:
            self.invalidate_official_voices()
            index, error = self.official_voice_map()
            if error is not None and not index:
                raise OfficialAPIError(error or 502)
            copies = self.client.official_mirror_ids()
            pairs = [
                {"site_id": voice_id, "upstream_voice_id": voice_id}
                for voice_id, voice in sorted(index.items())
                if voice_id not in copies
                and voice.get("category") in ("cloned", "generated")
                and self.official_clone_bundle(voice_id) is None
            ]
        results = []
        for pair in pairs:
            if not isinstance(pair, dict):
                continue
            site_id = str(pair.get("site_id") or "").strip()
            upstream = str(pair.get("upstream_voice_id") or "").strip()
            try:
                result = self.official_clone_keep(site_id, upstream)
            except (OfficialCloneError, OfficialAPIError) as exc:
                result = {"voice_id": site_id, "error": str(exc)}
            results.append(result)
        return {
            "kept": sum(1 for result in results if result.get("kept")),
            "failed": sum(1 for result in results if result.get("error")),
            "voices": results,
        }

    def voiceprint_available(self) -> bool:
        return bool(self.cfg.voiceprint_cmd)

    def voiceprint_embed(self, clips: list[bytes]) -> list[list[float]]:
        """Speaker embeddings for audio clips, one per clip, in order."""
        with tempfile.TemporaryDirectory(prefix="voiceprint-") as scratch:
            paths = []
            for index, clip in enumerate(clips):
                path = Path(scratch) / f"{index:02d}.mp3"
                path.write_bytes(clip)
                paths.append(str(path))
            try:
                done = subprocess.run(
                    [*self.cfg.voiceprint_cmd, *paths],
                    capture_output=True,
                    timeout=VOICEPRINT_TIMEOUT,
                    check=False,
                )
            except (OSError, subprocess.TimeoutExpired) as exc:
                raise RuntimeError(f"voiceprint did not run: {exc}") from None
        if done.returncode != 0:
            tail = done.stderr[-300:].decode("utf-8", "replace").strip()
            raise RuntimeError(f"voiceprint exited {done.returncode}: {tail}")
        try:
            embeddings = json.loads(done.stdout)["embeddings"]
        except (ValueError, KeyError, TypeError):
            raise RuntimeError("voiceprint answered something other than embeddings") from None
        if not isinstance(embeddings, list) or len(embeddings) != len(clips):
            raise RuntimeError("voiceprint answered the wrong number of embeddings")
        return embeddings

    def voiceprint_measure(self, voice_id: str, key: str) -> list[dict]:
        """Speak every voiceprint line on one account and embed each take."""
        jobs = [
            (line, text)
            for _ in range(VOICEPRINT_ROUNDS)
            for line, text in VOICEPRINT_LINES
        ]
        with ThreadPoolExecutor(max_workers=3) as pool:
            clips = list(
                pool.map(
                    lambda job: self.client.official_voiceprint_speech(voice_id, key, job[1]),
                    jobs,
                )
            )
        embeddings = self.voiceprint_embed(clips)
        takes = []
        counts: dict[str, int] = {}
        for (line, _), clip, embedding in zip(jobs, clips, embeddings):
            counts[line] = counts.get(line, 0) + 1
            takes.append(
                {
                    "file": f"{line}-{counts[line]}.mp3",
                    "line": line,
                    "embedding": embedding,
                    "audio": clip,
                }
            )
        return takes

    @staticmethod
    def voiceprint_lines(takes) -> dict[str, list[list[float]]]:
        lines: dict[str, list[list[float]]] = {}
        for take in takes:
            lines.setdefault(str(take.get("line") or ""), []).append(take["embedding"])
        return lines

    @staticmethod
    def voiceprint_mean(values) -> float:
        values = list(values)
        return sum(values) / len(values) if values else 0.0

    @classmethod
    def voiceprint_consistency(cls, embeddings: list[list[float]]) -> float:
        """How alike the takes of one line are to each other."""
        return cls.voiceprint_mean(
            sum(x * y for x, y in zip(a, b))
            for index, a in enumerate(embeddings)
            for b in embeddings[index + 1:]
        )

    def voiceprint_compare(self, baseline: dict, takes: list[dict]) -> dict:
        """Score a rebuild against the original's voiceprint.

        Two takes of the same voice are never identical (the model has no
        working seed), so the bar is how alike each side's own takes are,
        less a small margin; only lines spoken with today's text count.
        """
        texts = dict(VOICEPRINT_LINES)
        recorded = baseline.get("texts") or {}
        original = {
            line: embeddings
            for line, embeddings in self.voiceprint_lines(baseline.get("takes") or []).items()
            if recorded.get(line) == texts.get(line)
        }
        rebuilt = self.voiceprint_lines(takes)
        lines = sorted(set(original) & set(rebuilt))
        if not lines:
            raise RuntimeError("the voiceprint shares no line with today's check")
        cross = {
            line: self.voiceprint_mean(
                sum(x * y for x, y in zip(a, b))
                for a in rebuilt[line]
                for b in original[line]
            )
            for line in lines
        }
        consistency = self.voiceprint_mean(
            (
                self.voiceprint_consistency(original[line])
                + self.voiceprint_consistency(rebuilt[line])
            )
            / 2
            for line in lines
        )
        score = self.voiceprint_mean(cross.values())
        bar = consistency - VOICEPRINT_MARGIN
        return {
            "score": round(score, 4),
            "bar": round(bar, 4),
            "passed": score >= bar,
            "lines": {line: round(value, 4) for line, value in cross.items()},
        }

    def official_voiceprint(self, directory: Path) -> dict | None:
        try:
            data = json.loads(
                (directory / VOICEPRINT_DIR / "print.json").read_text("utf-8")
            )
        except (OSError, ValueError):
            return None
        return data if isinstance(data, dict) and data.get("takes") else None

    def official_original_key(self, voice_id: str, refresh: bool = True) -> str | None:
        """The account holding a voice itself, never one holding a copy."""
        copies = frozenset(self.client.official_mirror_snapshot().get(voice_id) or {})
        for attempt in range(2 if refresh else 1):
            if attempt:
                self.invalidate_official_voices()
                self.official_voice_map()
            holders = (self.client.official_voice_holders_of(voice_id) or frozenset()) - copies
            for key in self.client.official_keys_available():
                if self.client.official_key_id(key) in holders:
                    return key
        return None

    def official_fingerprint(
        self,
        site_id: str,
        upstream_voice_id: str = "",
        force: bool = False,
        refresh: bool = True,
    ) -> dict:
        """Record the voiceprint a rebuild of this voice will be held to."""
        if not self.voiceprint_available():
            raise OfficialCloneError(503, "unavailable", "voiceprint is not configured")
        directory = self.official_clone_path(site_id)
        if not self.official_clone_has_sample(directory):
            raise OfficialCloneError(404, "sample_missing", "这个音色还没有留底")
        if not force and self.official_voiceprint(directory) is not None:
            return {"voice_id": site_id, "fingerprinted": False}
        try:
            meta = json.loads((directory / "meta.json").read_text("utf-8"))
        except (OSError, ValueError):
            meta = {}
        upstream = (
            str(upstream_voice_id or "").strip()
            or str(meta.get("upstream_voice_id") or "").strip()
            or site_id
        )
        key = self.official_original_key(upstream, refresh)
        if key is None:
            raise OfficialCloneError(409, "not_live", "这个音色现在不在任何账号上，启用后再做声纹")
        takes = self.voiceprint_measure(upstream, key)
        self.official_fingerprint_store(directory, upstream, key, takes)
        consistency = self.voiceprint_mean(
            self.voiceprint_consistency(embeddings)
            for embeddings in self.voiceprint_lines(takes).values()
        )
        LOG.info(
            "voiceprint recorded voice=%s upstream=%s consistency=%.3f",
            site_id,
            upstream,
            consistency,
        )
        return {
            "voice_id": site_id,
            "fingerprinted": True,
            "consistency": round(consistency, 4),
        }

    def official_fingerprint_store(
        self, directory: Path, upstream_voice_id: str, key: str, takes: list[dict]
    ) -> None:
        staging = Path(tempfile.mkdtemp(prefix=".tmp-print-", dir=directory))
        try:
            for take in takes:
                (staging / take["file"]).write_bytes(take["audio"])
            (staging / "print.json").write_text(
                json.dumps(
                    {
                        "model": VOICEPRINT_MODEL,
                        "settings": VOICEPRINT_SETTINGS,
                        "texts": dict(VOICEPRINT_LINES),
                        "upstream_voice_id": upstream_voice_id,
                        "key_id": self.client.official_key_id(key)[:8],
                        "created_unix": int(time.time()),
                        "takes": [
                            {
                                "file": take["file"],
                                "line": take["line"],
                                "embedding": take["embedding"],
                            }
                            for take in takes
                        ],
                    },
                    ensure_ascii=False,
                ),
                "utf-8",
            )
            target = directory / VOICEPRINT_DIR
            shutil.rmtree(target, ignore_errors=True)
            staging.rename(target)
        except OSError:
            shutil.rmtree(staging, ignore_errors=True)
            raise

    def official_fingerprint_later(self, site_id: str, upstream_voice_id: str = "") -> None:
        """Record a new voice's voiceprint off the request path."""
        if not self.voiceprint_available():
            return

        def record() -> None:
            try:
                self.official_fingerprint(site_id, upstream_voice_id)
            except (OfficialCloneError, OfficialAPIError, RuntimeError, OSError) as exc:
                LOG.warning("voiceprint record failed voice=%s: %s", site_id, exc)

        threading.Thread(target=record, daemon=True).start()

    def official_fingerprint_all(self, limit: int = 20) -> dict:
        """Record the voiceprint of live voices that have none, a few at a time."""
        if not self.voiceprint_available():
            return {"fingerprinted": 0, "failed": 0, "voices": [], "reason": "voiceprint is not configured"}
        self.invalidate_official_voices()
        index, _ = self.official_voice_map()
        try:
            entries = sorted(self.cfg.official_clone_dir.iterdir())
        except OSError:
            entries = []
        voices = []
        fingerprinted = failed = waiting = 0
        for directory in entries:
            if directory.name.startswith(".") or not directory.is_dir():
                continue
            if self.official_voiceprint(directory) is not None:
                continue
            try:
                meta = json.loads((directory / "meta.json").read_text("utf-8"))
            except (OSError, ValueError):
                meta = {}
            upstream = str(meta.get("upstream_voice_id") or "").strip() or directory.name
            # A stowed voice is on no account; its first restore records it.
            if upstream not in index:
                continue
            if fingerprinted + failed >= limit:
                waiting += 1
                continue
            try:
                self.official_fingerprint(directory.name, upstream, refresh=False)
                fingerprinted += 1
            except (OfficialCloneError, OfficialAPIError, RuntimeError, OSError) as exc:
                failed += 1
                voices.append({"voice_id": directory.name, "error": str(exc)})
        return {
            "fingerprinted": fingerprinted,
            "failed": failed,
            "waiting": waiting,
            "voices": voices,
        }

    def official_voiceprint_report(self, site_id: str) -> dict:
        directory = self.official_clone_path(site_id)
        baseline = self.official_voiceprint(directory)
        try:
            checks = json.loads((directory / "voiceprint-checks.json").read_text("utf-8"))
        except (OSError, ValueError):
            checks = []
        fingerprint = None
        if baseline is not None:
            fingerprint = {
                "created_unix": baseline.get("created_unix"),
                "key_id": baseline.get("key_id"),
                "upstream_voice_id": baseline.get("upstream_voice_id"),
                "consistency": {
                    line: round(self.voiceprint_consistency(embeddings), 4)
                    for line, embeddings in self.voiceprint_lines(baseline["takes"]).items()
                },
            }
        return {"voice_id": site_id, "fingerprint": fingerprint, "checks": checks}

    def official_voiceprint_note(self, directory: Path | None, entry: dict) -> None:
        """Keep the last checks of a voice next to its takes, for the panel."""
        if directory is None:
            return
        path = directory / "voiceprint-checks.json"
        with self.voiceprint_lock:
            try:
                checks = json.loads(path.read_text("utf-8"))
            except (OSError, ValueError):
                checks = []
            if not isinstance(checks, list):
                checks = []
            checks = [*checks, entry][-20:]
            try:
                path.write_text(json.dumps(checks, ensure_ascii=False), "utf-8")
            except OSError as exc:
                LOG.warning("voiceprint note failed dir=%s: %s", directory.name, exc)

    def official_voice_discard(self, voice_id: str) -> None:
        try:
            self.client.official_voice_delete(voice_id)
        except OfficialAPIError as exc:
            # A leftover attempt only costs a slot; the operator sees it in
            # the account listing.
            LOG.warning(
                "voiceprint discard failed voice=%s status=%s",
                voice_id,
                exc.status or "transport",
            )

    def official_voice_add_checked(
        self, name: str, samples, key: str | None, directory: Path | None
    ) -> tuple[str, dict]:
        """Rebuild a voice on `key`, keeping the attempt closest to the original.

        Rebuilds of the same takes differ from one another, and most are
        indistinguishable from the original; an unlucky one is retried while
        the gateway is still waiting. The best attempt is kept even when none
        passes, marked for a human to listen to.
        """
        started = time.monotonic()
        baseline = self.official_voiceprint(directory) if directory is not None else None
        best: tuple[str, dict] | None = None
        for attempt in range(1, VOICEPRINT_ATTEMPTS + 1):
            try:
                voice_id = self.client.official_voice_add(name, samples, key)
            except OfficialAPIError:
                if best is None:
                    raise
                # No room or no edits left for another try.
                break
            if baseline is None or key is None or not self.voiceprint_available():
                reason = (
                    "voiceprint is not configured"
                    if not self.voiceprint_available()
                    else "no voiceprint recorded" if baseline is None else "account unknown"
                )
                return voice_id, {"status": "unchecked", "reason": reason}
            try:
                verdict = self.voiceprint_compare(
                    baseline, self.voiceprint_measure(voice_id, key)
                )
            except (OfficialAPIError, RuntimeError, OSError) as exc:
                LOG.warning("voiceprint check failed voice=%s: %s", voice_id, exc)
                if best is None:
                    return voice_id, {"status": "unchecked", "reason": "check failed"}
                self.official_voice_discard(voice_id)
                break
            verdict["attempt"] = attempt
            LOG.info(
                "voiceprint check voice=%s attempt=%d score=%.3f bar=%.3f",
                voice_id,
                attempt,
                verdict["score"],
                verdict["bar"],
            )
            if best is None or verdict["score"] > best[1]["score"]:
                if best is not None:
                    self.official_voice_discard(best[0])
                best = (voice_id, verdict)
            else:
                self.official_voice_discard(voice_id)
            if verdict["passed"] or time.monotonic() - started > VOICEPRINT_BUDGET:
                break
        voice_id, verdict = best
        verdict["status"] = "passed" if verdict["passed"] else "review"
        return voice_id, verdict

    def official_clone_remove_upstream(self, voice_id: str) -> None:
        """Delete an instant clone upstream; an already missing one is fine.

        The id comes from the gateway, and this account also holds premade,
        professional and Voice Design voices every user relies on. Look first
        and refuse anything that is not an instant clone, so a wrong id in the
        gateway can never delete a shared voice.
        """
        if not VOICE_ID_RE.fullmatch(voice_id or ""):
            raise OfficialCloneError(400, "bad_request", "invalid upstream_voice_id")
        try:
            voice = self.client.official_voice(voice_id)
        except OfficialAPIError as exc:
            # The pool answers 400 voice_not_found on the account that does not
            # hold the clone and the lookup already walks every account, so a
            # 400 here means nobody has it — the same "already gone" a 404 is.
            if exc.status != 404 and not (
                exc.status == 400 and is_voice_not_found_detail(exc.detail)
            ):
                raise
            voice = None
        if voice is not None:
            if voice.get("voice_id") != voice_id or voice.get("category") != "cloned":
                LOG.warning(
                    "official clone refused to delete voice=%s category=%s",
                    voice_id,
                    voice.get("category"),
                )
                raise OfficialCloneError(
                    400, "bad_request", "only instant clones can be removed"
                )
            try:
                self.client.official_voice_delete(voice_id)
            except OfficialAPIError as exc:
                if exc.status != 404:
                    raise
        self.invalidate_official_voices(voice_id)

    def official_clone_rename(
        self, site_id: str, upstream_voice_id: str, name
    ) -> dict:
        """Rename a clone in place.

        The sample and the voice id stay the same, so this costs no slot and
        no re-upload; the stored meta is updated too, otherwise a later
        restore would bring the voice back under its old name.
        """
        directory = self.official_clone_path(site_id)
        name = self.official_clone_name(name)
        if not VOICE_ID_RE.fullmatch(upstream_voice_id or ""):
            raise OfficialCloneError(400, "bad_request", "invalid upstream_voice_id")
        if self.cfg.fish_ready and not self.cfg.official_keys:
            target = self.fish_reference(site_id)
            if not target:
                raise OfficialCloneError(
                    404, "not_found", "这个音色尚未迁移到 Fish 官方通道，请联系站长处理"
                )
            account, reference_id = target
            labels = self.official_clone_labels(site_id, directory)
            tags = fish_voice_tags(labels)
            try:
                self.client.fish_update_tags(
                    account, reference_id, tags, title=name
                )
            except FishAPIError as exc:
                raise OfficialCloneError(
                    502, "upstream_error", "改名没成功，请稍后再试"
                ) from exc
            with self.fish_lock:
                entry = self.fish_clones.get(site_id)
                if entry is not None:
                    entry["t"] = tags
                    self._save_fish_clones()
            meta_path = directory / "meta.json"
            try:
                meta = json.loads(meta_path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                meta = {}
            if not isinstance(meta, dict):
                meta = {}
            meta["name"] = name
            try:
                meta_path.write_text(json.dumps(meta, ensure_ascii=False), "utf-8")
            except OSError as exc:
                LOG.warning("official clone meta write failed site=%s: %s", site_id, exc)
            self.invalidate_official_voices()
            return {"ok": True, "name": name}
        # Only instant clones may be touched here: the same account also holds
        # premade and Voice Design voices every user on the site relies on.
        try:
            voice = self.client.official_voice(upstream_voice_id)
        except OfficialAPIError as exc:
            # The lookup walks the whole pool; a 400 voice_not_found means the
            # account that answered does not hold it, and once no account does
            # the voice is gone just like a 404.
            if exc.status == 404 or (
                exc.status == 400 and is_voice_not_found_detail(exc.detail)
            ):
                raise OfficialCloneError(
                    404, "not_found", "这个音色在上游已经不存在了，请刷新列表"
                ) from None
            raise
        if voice.get("category") != "cloned":
            raise OfficialCloneError(400, "bad_request", "只能改克隆音色的名字")
        try:
            self.client.official_voice_edit(upstream_voice_id, name)
        except OfficialAPIError as exc:
            if exc.status and 400 <= exc.status < 500:
                raise OfficialCloneError(
                    exc.status, "bad_request", "改名没成功，请稍后再试"
                ) from None
            raise
        meta_path = directory / "meta.json"
        try:
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            meta = {}
        if not isinstance(meta, dict):
            meta = {}
        meta["name"] = name
        try:
            meta_path.write_text(json.dumps(meta, ensure_ascii=False), "utf-8")
        except OSError as exc:
            LOG.warning("official clone meta write failed voice=%s: %s", site_id, exc)
        self.invalidate_official_voices()
        LOG.info("official clone renamed site=%s voice=%s", site_id, upstream_voice_id)
        return {"ok": True, "name": name}

    def official_clone_stow(self, site_id: str, upstream_voice_id: str) -> dict:
        directory = self.official_clone_path(site_id)
        # Stowing is only reversible through the kept takes; without one the
        # voice would be gone for good, so refuse and let the gateway pick
        # another one.
        if not self.official_clone_has_sample(directory):
            raise OfficialCloneError(404, "sample_missing", "录音不在了，不能收起")
        if self.cfg.fish_ready and not self.cfg.official_keys:
            self.fish_remove_voice(site_id)
            LOG.info("official clone stowed on Fish site=%s voice=%s", site_id, upstream_voice_id)
            return {"ok": True}
        self.official_clone_remove_upstream(upstream_voice_id)
        LOG.info("official clone stowed site=%s voice=%s", site_id, upstream_voice_id)
        return {"ok": True}

    def official_clone_delete(self, site_id: str, upstream_voice_id: str) -> dict:
        directory = self.official_clone_path(site_id)
        if self.cfg.fish_ready and not self.cfg.official_keys:
            self.fish_remove_voice(site_id)
        # A stowed clone has nothing upstream; the gateway may omit the id.
        elif upstream_voice_id:
            self.official_clone_remove_upstream(upstream_voice_id)
        else:
            self.invalidate_official_voices()
        try:
            shutil.rmtree(directory)
        except FileNotFoundError:
            pass
        except OSError as exc:
            LOG.warning("official clone sample removal failed site=%s: %s", site_id, exc)
            raise OfficialCloneError(
                502, "upstream_error", "official clone sample could not be removed"
            ) from None
        LOG.info("official clone deleted site=%s voice=%s", site_id, upstream_voice_id or "-")
        return {"ok": True}

    def official_budget_add(self, chars: int) -> None:
        budget = self.cfg.official_monthly_char_budget
        if budget > 0:
            with self.official_usage_lock:
                usage = self._official_usage()
                usage["chars"] += max(0, chars)
                self._official_write_usage(usage)
        # The next request should re-read the account instead of trusting a
        # usage snapshot taken before this generation.
        with self.official_account_lock:
            self.official_accounts.clear()
        with self.official_credit_lock:
            self.official_credit_cache.clear()
            self.official_credit_errors.clear()

    def fish_catalog(self) -> dict:
        """List only voices the Fish-backed official route can actually serve."""
        official_clone_ids = set()
        if NEWAPI_DB_PATH:
            try:
                uri = "file:" + NEWAPI_DB_PATH + "?mode=ro"
                with contextlib.closing(sqlite3.connect(uri, uri=True, timeout=1.0)) as db:
                    official_clone_ids = {
                        str(row[0])
                        for row in db.execute(
                            "SELECT voice_id FROM user_voices WHERE engine = 'official'"
                        )
                    }
            except Exception:
                LOG.debug("official clone catalog lookup failed", exc_info=True)

        presets = []
        seen = set()
        for raw in self.cfg.voice_catalog():
            item = dict(raw)
            voice_id = str(item.get("voice_id") or "")
            if not voice_id:
                continue
            if voice_id in self.cfg.official_voice_ids:
                available = self.fish_voice_available(voice_id)
                item["official"] = available
                if available:
                    item["provider"] = "fish"
                else:
                    item.pop("provider", None)
            if item.get("source") != "library":
                item["source"] = "preset"
            item["status"] = "ready"
            presets.append(item)
            seen.add(voice_id)

        for voice_id in sorted(OFFICIAL_LIBRARY_VOICE_IDS):
            if voice_id in seen:
                continue
            available = self.fish_voice_available(voice_id)
            item = {
                "voice_id": voice_id,
                "name": OFFICIAL_VOICE_ID_NAMES.get(voice_id, voice_id),
                "labels": {},
                "aliases": [],
                "source": "preset",
                "status": "ready",
                "official": available,
            }
            if available:
                item["provider"] = "fish"
            presets.append(item)
            seen.add(voice_id)

        root = self.cfg.official_clone_dir
        try:
            directories = sorted(root.iterdir())
        except OSError:
            directories = []
        for directory in directories:
            voice_id = directory.name
            if (
                voice_id in seen
                or voice_id in official_clone_ids
                or not VOICE_ID_RE.fullmatch(voice_id)
                or not self.fish_voice_available(voice_id)
            ):
                continue
            labels = self.official_clone_labels(voice_id, directory)
            try:
                meta = json.loads((directory / "meta.json").read_text(encoding="utf-8"))
            except (OSError, ValueError):
                meta = {}
            name = str((meta or {}).get("name") or voice_id)
            presets.append(
                {
                    "voice_id": voice_id,
                    "name": name,
                    "labels": labels,
                    "aliases": [],
                    "source": "preset",
                    "status": "ready",
                    "official": True,
                    "provider": "fish",
                }
            )
            seen.add(voice_id)

        cloned, error = self.cloned_voices()
        for item in cloned:
            presets.append(
                {
                    "voice_id": str(item.get("id")),
                    "name": str(item.get("voice_name") or item.get("id")),
                    "labels": {
                        "gender": str(item.get("gender") or ""),
                        "language": str(item.get("language_tag") or ""),
                    },
                    "aliases": [],
                    "source": "cloned",
                    "status": str(item.get("status") or ""),
                }
            )
        for item in presets:
            voice_id = str(item.get("voice_id") or "")
            labels = item.get("labels") or {}
            item["id"] = voice_id
            item["locale"] = str(labels.get("language") or "")
            item["gender"] = str(labels.get("gender") or "")
        default_voice_id = self.cfg.voice
        if default_voice_id in self.cfg.official_voice_ids and not self.fish_voice_available(
            default_voice_id
        ):
            default_voice_id = ""
        payload = {
            "voices": presets,
            "default_voice_id": default_voice_id,
            "official_provider": "fish",
            "official_capabilities": {
                "streaming": True,
                "timestamps": True,
                "audio_tags": True,
                "pronunciation_dictionaries": True,
                "audio_effects": False,
                "speed": True,
                "stability": False,
                "similarity_boost": False,
                "style": False,
                "speaker_boost": False,
                "voice_design": True,
                "music": False,
                "sound_generation": False,
                "audio_isolation": False,
                "voice_changer": False,
                "realtime_stt": False,
            },
        }
        if error:
            payload["cloned_error"] = error
        return payload

    def catalog(self) -> dict:
        if self.cfg.fish_ready and not self.cfg.official_keys:
            return self.fish_catalog()
        official_voices = {}
        official_index, official_error = self.official_voice_map()
        # A mirrored copy carries its own upstream id and the same name; only
        # the site id belongs in the picker, or every mirrored voice shows up
        # twice.
        copy_ids = self.client.official_mirror_ids()
        # Every voice in the official account (premade, professional and any
        # Voice Design creation) can be synthesized officially. Instant clones
        # belong to one site user each, so the gateway lists them per owner;
        # they stay official for routing (official_voice_state) but are not
        # published to every caller here.
        for voice_id, voice in sorted(official_index.items()):
            if voice.get("category") == "cloned" or voice_id in copy_ids:
                continue
            official_voices[voice_id] = self.official_voice_item(voice, "preset")
        listed = set(official_index)
        # The listing is incomplete for this account (25 voices while dozens
        # more synthesize fine), so ask about every id we know is official. One
        # request each would add ~40 round trips to a cold page view, so they go
        # out a few at a time; every answer is cached for the same TTL as the
        # listing, which makes later page views free.
        missing = [
            voice_id
            for voice_id in sorted(
                set(self.cfg.official_voice_ids) | OFFICIAL_LIBRARY_VOICE_IDS
            )
            if voice_id not in listed
        ] if official_index else []
        # When the listing itself failed, every detail request would just sit on
        # the same timeout; the catalog then carries only what is cached.
        # A sweep that ran out of time is parked for the same short TTL as a
        # failed listing, otherwise every page view pays the deadline again.
        sweep = []
        if missing and self.official_voice_detail_at <= time.time():
            sweep, truncated = self.official_voices_fetch(missing)
            with self.official_voice_lock:
                self.official_voice_detail_at = (
                    time.time() + OFFICIAL_ELEVENLABS_VOICE_ERROR_TTL
                    if truncated and not any(voice for _, voice, _ in sweep)
                    else 0.0
                )
        for voice_id, voice, error_status in sweep:
            if voice is None:
                if error_status is not None:
                    official_error = error_status
                continue
            item = self.official_voice_item(voice, "preset")
            # Keep the id we asked about: a migrated legacy id answers with the
            # voice it now points at, and the picker has to hand back a value
            # that synthesizes. The account's own name for that id travels in
            # `aliases` so the list still shows which person speaks.
            if item["voice_id"] != voice_id:
                item["aliases"] = sorted({*item["aliases"], item["name"]})
                item["voice_id"] = voice_id
                published = OFFICIAL_VOICE_ID_NAMES.get(voice_id)
                if published:
                    item["name"] = OFFICIAL_VOICE_DISPLAY_NAMES.get(
                        published, published
                    )
            official_voices[voice_id] = item
        # A failed account listing used to blank every official voice out of the
        # picker, even though the documented ids keep synthesizing fine (only
        # the listing endpoint stalls). Fall back to the ids compiled into this
        # file so the list stays usable; a later listing or sweep replaces these
        # entries with the account's own details.
        if official_error is not None or not official_voices:
            for voice_id in sorted(OFFICIAL_LIBRARY_VOICE_IDS):
                if voice_id in official_voices:
                    continue
                official_voices[voice_id] = self.official_voice_item(
                    {
                        "voice_id": voice_id,
                        "name": OFFICIAL_VOICE_ID_NAMES.get(voice_id, voice_id),
                    },
                    "preset",
                )
        presets = [
            item
            for item in self.cfg.voice_catalog()
            if str(item.get("voice_id") or "") not in self.cfg.official_voice_ids
        ]
        presets.extend(official_voices.values())
        for item in presets:
            if item.get("source") != "library":
                item["source"] = "preset"
            item["status"] = "ready"
        cloned, error = self.cloned_voices()
        for item in cloned:
            presets.append(
                {
                    "voice_id": str(item.get("id")),
                    "name": str(item.get("voice_name") or item.get("id")),
                    "labels": {
                        "gender": str(item.get("gender") or ""),
                        "language": str(item.get("language_tag") or ""),
                    },
                    "aliases": [],
                    "source": "cloned",
                    "status": str(item.get("status") or ""),
                }
            )
        # OpenAI-shaped clients look for `id`, not `voice_id`: Operit's voice
        # picker skips every entry without an `id` and then reports "empty voice
        # list" for the whole endpoint. Publish both spellings plus the locale
        # and gender keys those clients display.
        for item in presets:
            voice_id = str(item.get("voice_id") or "")
            labels = item.get("labels") or {}
            item["id"] = voice_id
            item["locale"] = str(labels.get("language") or "")
            item["gender"] = str(labels.get("gender") or "")
        default_voice_id = self.cfg.voice
        if (
            default_voice_id in self.cfg.official_voice_ids
            and default_voice_id not in official_voices
        ):
            default_voice_id = ""
        payload = {"voices": presets, "default_voice_id": default_voice_id}
        # Voices the upstream asked to verify. Carried both per item and as a
        # map so the gateway can flag the clones it reads from its own database.
        flags = self.client.voice_verification_flags()
        if flags:
            for item in presets:
                if str(item.get("voice_id") or "") in flags:
                    item["verification_required"] = True
            payload["verification_required"] = flags
        if official_error is not None:
            payload["official_error"] = official_error
        if error:
            payload["cloned_error"] = error
        return payload

    def library(
        self,
        source: str,
        search: str = "",
        page: int = 0,
        page_size: int = 30,
        gender: str = "",
        language: str = "",
    ) -> dict:
        """Browse the ElevenLabs default/shared voice libraries.

        The upstream returns many fields the studio does not use; normalise to
        the same shape as the local catalog so the frontend has one renderer.
        A short cache keeps search keystrokes from turning into upstream calls.
        """
        if self.cfg.fish_ready and not self.cfg.official_keys:
            if source == "default":
                # The official tab means site presets the Fish route can serve,
                # not the same public Fish models returned by `shared`.
                needle = search.strip().lower()
                voices = []
                for item in self.catalog().get("voices", []):
                    if item.get("provider") != "fish" or item.get("official") is not True:
                        continue
                    if needle and needle not in (
                        f"{item.get('name') or ''} {item.get('description') or ''} "
                        f"{item.get('labels') or {}}"
                    ).lower():
                        continue
                    voices.append(
                        {
                            **item,
                            "source": "fish",
                            "licensed": True,
                            "preview_url": "",
                            "preview_proxied": True,
                        }
                    )
                return {
                    "voices": voices,
                    "page": 0,
                    "has_more": False,
                    "source": "fish",
                    "provider": "fish",
                }
            account = self.cfg.fish_accounts[0]
            return self.client.fish_library(
                account, search, page, page_size, gender, language
            )
        if source == "shared" and self.cfg.official_keys:
            # The official group can speak a community voice straight from
            # the library, so browse the library on the official account: it
            # reports each voice's commercial rate, which the mirror omits.
            return self.official_shared_library(
                search, page, page_size, gender, language
            )
        base = LIBRARY_SOURCES[source]
        params = {"page_size": str(page_size)}
        if search:
            params["search"] = search
        if source == "shared":
            params["page"] = str(page)
            params["sort"] = "trending"
            if gender:
                params["gender"] = gender
            if language:
                params["required_languages"] = language
        elif source == "minimax":
            # MiniMax filters by the exact language label ("Chinese
            # (Mandarin)"), ignores `gender`, and pages with `page`.
            params["page"] = str(page)
            if language:
                params["language"] = language
        elif source == "capcut":
            # CapCut pages from 1 and accepts ISO language codes plus gender.
            params["page"] = str(page + 1)
            if language:
                params["language"] = language
            if gender:
                params["gender"] = gender
        query = urllib.parse.urlencode(sorted(params.items()))
        cache_key = f"{source}?{query}"
        now = time.time()
        with self.library_lock:
            cached = self.library_cache.get(cache_key)
            cached_result = cached[1] if cached and cached[0] > now else None
        if cached_result is not None:
            return self._official_library_result(source, cached_result, search)

        target = self.cfg.primary if source == "capcut" else self.new_supplier()
        try:
            status, payload = self.client.request(
                "GET",
                f"{target.base_url}{base}?{query}",
                target.api_key,
                timeout=LIBRARY_TIMEOUT,
            )
            if status != 200:
                raise RuntimeError(f"status {status}")
            data = json.loads(payload or b"{}")
            if source in ("minimax", "capcut"):
                raw = data.get("voice_list") if isinstance(data, dict) else None
            else:
                raw = data.get("voices") if isinstance(data, dict) else None
            if not isinstance(raw, list):
                raise RuntimeError("unexpected voice library payload")
        except Exception:
            # A stale list beats an empty picker: the catalog changes slowly and
            # the proxy is the usual failure point.
            with self.library_lock:
                stale = self.library_cache.get(cache_key)
            if stale:
                return self._official_library_result(source, stale[1], search)
            raise
        voices = []
        for item in raw:
            if not isinstance(item, dict) or not item.get("voice_id"):
                continue
            if source == "minimax":
                normalized = minimax_library_voice(item)
                if normalized:
                    voices.append(normalized)
                continue
            if source == "capcut":
                normalized = capcut_library_voice(item)
                if normalized:
                    voices.append(normalized)
                continue
            voices.append(
                {
                    "voice_id": str(item["voice_id"]),
                    "name": str(item.get("name") or item["voice_id"]),
                    "description": str(item.get("description") or ""),
                    "preview_url": str(item.get("preview_url") or ""),
                    "labels": {
                        "gender": str(item.get("gender") or ""),
                        "language": str(item.get("language") or ""),
                        "accent": str(item.get("accent") or ""),
                        "age": str(item.get("age") or ""),
                        "use_case": str(item.get("use_case") or ""),
                    },
                    "source": "library",
                }
            )
        if source == "minimax" and gender:
            # The MiniMax endpoint has no gender filter; narrow the page here
            # so the picker still honours the control.
            wanted = gender.lower()
            voices = [
                voice
                for voice in voices
                if (voice["labels"]["gender"] or "").lower() == wanted
            ]
        result = {
            "voices": voices,
            "page": page,
            # The premade library endpoint has no page parameter, so asking
            # for "more" would just repeat the first page.
            "has_more": bool(data.get("has_more")) if source != "default" else False,
            "source": source,
        }
        with self.library_lock:
            if len(self.library_cache) >= LIBRARY_CACHE_MAX:
                oldest = min(
                    self.library_cache, key=lambda key: self.library_cache[key][0]
                )
                self.library_cache.pop(oldest, None)
            self.library_cache[cache_key] = (now + LIBRARY_CACHE_TTL, result)
        return self._official_library_result(source, result, search)

    def new_supplier(self) -> Upstream:
        return self.cfg.genvoice if self.cfg.genvoice.configured else self.cfg.primary

    def supplier_voice(self, provider: str, voice: str) -> tuple[Upstream, str]:
        raw = supplier_id(voice, GENVOICE_VOICE_PREFIX)
        if provider == "capcut" and raw is None:
            return self.cfg.primary, voice
        if raw is not None:
            if not self.cfg.genvoice.configured or provider not in ("", "minimax"):
                raise ValueError("This cloned voice requires GenVoice MiniMax")
            return self.cfg.genvoice, raw
        if provider in ("", "minimax") and CLONE_ID_RE.fullmatch(voice):
            return self.cfg.primary, voice
        return self.new_supplier(), voice

    def proxy_voice(self, method: str, path: str, body: bytes | None = None,
                    content_type: str | None = None) -> tuple[int, bytes]:
        name, _, tail = path.strip("/").partition("/")
        if name == "clone" and method == "POST":
            target, raw = self.new_supplier(), name
        elif name == "processing" and method == "GET" and self.cfg.genvoice.configured:
            voices, error = self.cloned_voices(force=True)
            if error and not voices:
                return 502, json.dumps({"error": {"message": "Unable to read cloned voices"}}).encode()
            return 200, json.dumps({"voices": [v for v in voices if v.get("status") == "processing"]}).encode()
        else:
            raw = supplier_id(name, GENVOICE_VOICE_PREFIX) or name
            target = self.cfg.genvoice if raw != name else self.cfg.primary
            if not target.configured:
                raise ValueError("cloned voice supplier is unavailable")
        upstream = "/v1/minimax/voices/" + urllib.parse.quote(raw, safe="") + ("/" + tail if tail else "")
        status, payload = self.client.raw(method, target.base_url + upstream, target.api_key,
                                          body, content_type, 60)
        return tag_supplier_response(status, payload, GENVOICE_VOICE_PREFIX if target is self.cfg.genvoice else "", ("id",))

    # ---- async task proxies ---------------------------------------------
    def async_supplier(self, method: str, path: str, body: dict | None = None):
        parsed = urllib.parse.urlsplit(path)
        endpoint = parsed.path
        target = self.cfg.primary
        for route in TASK_ROUTES.values():
            prefix = route["list"] + "/"
            if not endpoint.startswith(prefix):
                continue
            tail = endpoint[len(prefix):]
            job, sep, rest = tail.partition("/")
            raw = supplier_id(urllib.parse.unquote(job), GENVOICE_TASK_PREFIX)
            if raw is not None:
                if not self.cfg.genvoice.configured:
                    raise ValueError("task supplier is unavailable")
                endpoint = prefix + urllib.parse.quote(raw, safe="") + (sep + rest if sep else "")
                return self.cfg.genvoice, urllib.parse.urlunsplit(parsed._replace(path=endpoint)), body
            return target, path, body
        if endpoint in ("/v1/models", "/v1/languages"):
            provider = urllib.parse.parse_qs(parsed.query).get("provider", [""])[0]
            if provider != "capcut":
                target = self.new_supplier()
        elif method == "POST" and endpoint in ("/v1/speech-to-text", "/v1/voice-changer"):
            target = self.new_supplier()
        elif method == "POST" and endpoint.startswith("/v1/text-to-speech/"):
            voice = urllib.parse.unquote(endpoint.rsplit("/", 1)[-1])
            target, raw = self.supplier_voice(str((body or {}).get("provider") or ""), voice)
            endpoint = "/v1/text-to-speech/" + urllib.parse.quote(raw, safe="")
        elif method == "POST" and endpoint == "/v1/dialogue":
            target = self.new_supplier()
            speakers = (body or {}).get("speakers")
            if isinstance(speakers, dict):
                normalized = {}
                old_private = False
                new_private = False
                for name, speaker in speakers.items():
                    if not isinstance(speaker, dict):
                        normalized[name] = speaker
                        continue
                    voice = speaker.get("voice_id")
                    if not isinstance(voice, str):
                        normalized[name] = speaker
                        continue
                    preferred, voice_id = self.supplier_voice(str(speaker.get("provider") or ""), voice)
                    old_private |= preferred is self.cfg.primary and (speaker.get("provider") == "capcut" or bool(CLONE_ID_RE.fullmatch(voice)))
                    new_private |= voice_id != voice
                    normalized[name] = {**speaker, "voice_id": voice_id}
                if old_private and new_private:
                    raise SpeechInputError("同一篇对白暂时无法混用两个供应商账号下的私有克隆音色")
                if old_private:
                    target = self.cfg.primary
                body = {**body, "speakers": normalized}
        return target, urllib.parse.urlunsplit(parsed._replace(path=endpoint)), body

    def proxy_json(self, method: str, path: str, body: dict | None = None) -> tuple[int, bytes]:
        try:
            target, path, body = self.async_supplier(method, path, body)
        except SpeechInputError as exc:
            return 400, json.dumps({"error": {"message": str(exc)}}, ensure_ascii=False).encode()
        url = f"{target.base_url}{path}"
        attempts = 3 if method == "GET" else 1
        for attempt in range(attempts):
            try:
                status, payload = self.client.request(method, url, target.api_key, body, 60)
            except urllib.error.URLError:
                if attempt + 1 >= attempts:
                    raise
                time.sleep(0.5 * (attempt + 1))
                continue
            if method == "GET" and status in (502, 503, 504) and attempt + 1 < attempts:
                time.sleep(0.5 * (attempt + 1))
                continue
            prefix = GENVOICE_TASK_PREFIX if target is self.cfg.genvoice and method != "DELETE" and urllib.parse.urlsplit(path).path not in ("/v1/models", "/v1/languages") else ""
            return tag_supplier_response(status, payload, prefix, ("id", "task_id"))
        raise RuntimeError("upstream did not answer")

    def proxy_raw(self, method: str, path: str, body: bytes | None,
                  content_type: str | None) -> tuple[int, bytes]:
        target, path, _ = self.async_supplier(method, path)
        status, payload = self.client.raw(method, f"{target.base_url}{path}", target.api_key,
                                          body, content_type, 120)
        return tag_supplier_response(status, payload, GENVOICE_TASK_PREFIX if target is self.cfg.genvoice else "", ("id", "task_id"))

    def task_detail(self, kind: str, task_id: str) -> dict:
        route = TASK_ROUTES[kind]
        status, payload = self.proxy_json(
            "GET", route["detail"].format(id=task_id)
        )
        if status != 200:
            raise RuntimeError(f"status {status}: {trim(payload)}")
        task = json.loads(payload or b"{}")
        if not isinstance(task, dict):
            raise RuntimeError("unexpected task payload")
        return task

    def trusted_result_url(self, url: str, task_id: str = "") -> bool:
        parsed = urllib.parse.urlsplit(url or "")
        target = self.cfg.genvoice if supplier_id(task_id, GENVOICE_TASK_PREFIX) else self.cfg.primary
        base = urllib.parse.urlsplit(target.base_url)
        return (
            parsed.scheme in ("http", "https")
            and bool(parsed.hostname)
            and parsed.hostname == base.hostname
        )

    def task_file(self, kind: str, task_id: str, name: str) -> tuple[str, bytes]:
        route = TASK_ROUTES[kind]
        field = route["files"].get(name)
        if not field:
            raise ValueError("unsupported file")
        task = self.task_detail(kind, task_id)
        result = task.get("result") or {}
        url = str(result.get(field) or "")
        if not url:
            raise LookupError("task has no file yet")
        if not self.trusted_result_url(url, task_id):
            raise RuntimeError("result file is not served by the upstream host")
        return self.client.fetch_file(url)

    def capcut_preview(self, voice_id: str) -> tuple[str, bytes]:
        target = self.cfg.primary
        url = f"{target.base_url}/v1/capcut/voices/{urllib.parse.quote(voice_id)}/preview"
        return self.client.fetch_file(url, MAX_AUDIO)

    def fish_preview(self, voice_id: str, model: str, language: str) -> tuple[str, bytes]:
        if not self.cfg.fish_ready:
            raise FishVoiceUnavailable()
        is_reference = bool(re.fullmatch(r"[0-9a-fA-F]{32}", voice_id)) or voice_id.startswith(
            FISH_VOICE_PREFIX
        )
        if not is_reference and (
            not VOICE_ID_RE.fullmatch(voice_id) or not self.fish_voice_available(voice_id)
        ):
            raise FishVoiceUnavailable()
        cache_key = (voice_id, model, language)
        with self.fish_preview_lock:
            now = time.monotonic()
            cached = self.fish_preview_cache.get(cache_key)
            if cached and cached[0] > now:
                return "audio/mpeg", cached[1]
            if is_reference and not voice_id.startswith(FISH_VOICE_PREFIX):
                account = self._fish_pick_account()
                metadata = self.client.fish_voice_metadata(account, voice_id)
                if metadata.get("licensed") is not True:
                    raise FishAPIError(404)
                reference = voice_id
            else:
                route = self.fish_reference(voice_id) if not is_reference else None
                if is_reference:
                    account = self._fish_pick_account()
                    reference = voice_id[len(FISH_VOICE_PREFIX):]
                else:
                    if route is None:
                        raise FishVoiceUnavailable()
                    account, reference = route
            requested = (language.split(",")[0].strip() or None) if language else None
            text = (
                "你好，这是我的声音。"
                if requested and requested.lower().startswith("zh")
                else "Hello, this is a preview of my voice."
            )
            for attempt in (0, 1):
                try:
                    audio = self.client.fish_speech(
                        account,
                        reference,
                        text,
                        language=fish_text_language(text, requested),
                    )
                    break
                except FishAPIError as exc:
                    if attempt or exc.status not in (401, 402, 403, 404):
                        raise
                    if is_reference:
                        fallback = self._fish_pick_account(account.account_id)
                        if fallback is None:
                            raise
                        account = fallback
                    else:
                        self.fish_drop(voice_id, account)
                        route = self.fish_reference(voice_id, account.account_id)
                        if route is None:
                            raise
                        account, reference = route
            else:
                raise FishAPIError(502)
            # A preview is shared by every card/replay, but it must not become
            # a permanent audio store or spend credits on every page view.
            self.fish_preview_cache = {
                key: value
                for key, value in self.fish_preview_cache.items()
                if value[0] > now
            }
            if len(self.fish_preview_cache) >= FISH_PREVIEW_CACHE_MAX:
                oldest = min(self.fish_preview_cache, key=self.fish_preview_cache.get)
                self.fish_preview_cache.pop(oldest, None)
            self.fish_preview_cache[cache_key] = (now + FISH_PREVIEW_CACHE_TTL, audio)
            return "audio/mpeg", audio

    def languages(self, provider: str) -> tuple[int, bytes]:
        path = "/v1/languages"
        if provider:
            path += "?" + urllib.parse.urlencode({"provider": provider})
        return self.proxy_json("GET", path)

    def models(self, provider: str | None = None) -> tuple[int, bytes]:
        """Return one Vibi provider's model catalog."""
        if provider is None:
            return self.proxy_json("GET", "/v1/models")
        provider = provider.strip().lower()
        if provider not in ("elevenlabs", "minimax", "capcut"):
            raise ValueError("unknown TTS provider")
        if provider == "elevenlabs":
            return self.proxy_json("GET", "/v1/models")
        return self.proxy_json(
            "GET", "/v1/models?" + urllib.parse.urlencode({"provider": provider})
        )


    def targets(self) -> list[Upstream]:
        targets = [self.cfg.primary]
        if self.cfg.fallback.configured:
            targets.append(self.cfg.fallback)
        return targets

    @staticmethod
    def transient_task_error(exc: Exception) -> bool:
        return isinstance(exc, TaskFailed) and bool(
            TRANSIENT_TASK_ERROR_RE.search(str(exc))
        )

    @staticmethod
    def transient_request_error(exc: Exception) -> bool:
        if isinstance(exc, urllib.error.HTTPError):
            return exc.code == 429 or exc.code >= 500
        return isinstance(exc, (OSError, HTTPException)) or isinstance(
            exc.__cause__, (OSError, HTTPException)
        ) or bool(TRANSIENT_STATUS_RE.search(str(exc)))

    def recover_speech_result(self, operation: Callable, *args, deadline: float):
        """Retry only a read of the original task or its result, never submit."""
        for attempt in range(self.cfg.task_retries + 1):
            try:
                return operation(*args, deadline=deadline)
            except TaskFailed:
                raise
            except (RuntimeError, ValueError, OSError, HTTPException) as exc:
                remaining = deadline - time.monotonic()
                if (
                    not self.transient_request_error(exc)
                    or attempt >= self.cfg.task_retries
                    or remaining <= self.cfg.task_retry_delay
                ):
                    raise SpeechResultUnknown() from exc
                time.sleep(self.cfg.task_retry_delay)
        raise SpeechResultUnknown()

    def generate(
        self,
        provider: str,
        model: str,
        voice: str,
        text: str,
        settings: dict | None = None,
        language: str | None = None,
        *,
        upstream: Upstream | None = None,
    ) -> tuple[bytes, str]:
        """Keep paid submission separate from recoverable task/result reads.

        One deadline covers all targets and attempts. Never infer a refund from
        an error message: only explicit rejection or terminal zero-charge
        evidence allows another paid submission.
        """
        deadline = time.monotonic() + self.cfg.poll_timeout
        last_error: Exception | None = None
        for target in ([upstream] if upstream is not None else self.targets()):
            for attempt in range(self.cfg.task_retries + 1):
                if time.monotonic() >= deadline:
                    if last_error is not None:
                        raise last_error
                    raise TimeoutError("speech recovery budget exhausted before submit")
                try:
                    task_id = self.client.submit(
                        target, provider, model, voice, text, settings, language,
                        deadline=deadline,
                    )
                    audio_url, credits = self.recover_speech_result(
                        self.client.poll, target, task_id, deadline=deadline,
                    )
                    audio = self.recover_speech_result(
                        self.client.audio, audio_url, deadline=deadline,
                    )
                    source = "genvoice " if target is self.cfg.genvoice else ""
                    return audio, f"{source}upstream provider={provider} credits={credits}"
                except SubmitNotSent as exc:
                    last_error = exc
                except SubmitRejected as exc:
                    if exc.status not in (401, 403, 429):
                        raise
                    last_error = exc
                except TaskFailed as exc:
                    if not exc.retry_safe or not self.transient_task_error(exc):
                        raise
                    last_error = exc
                # Ambiguous submit and post-submit read errors propagate, so
                # neither this target nor a fallback can create a second task.
                remaining = deadline - time.monotonic()
                if attempt < self.cfg.task_retries:
                    if remaining <= self.cfg.task_retry_delay:
                        raise last_error
                    time.sleep(self.cfg.task_retry_delay)
        if last_error is not None:
            raise last_error
        raise RuntimeError("no upstream configured")

    def voice_label(self, voice_id: str) -> str:
        """Name a voice for an error message instead of echoing its random id.

        The caller typed a name; the id it maps to ("hZTuv9…") tells them
        nothing about what to change. Fall back to the id when the catalog
        does not know it — that answer is at least something they sent.
        """
        for item in self.cfg.voice_catalog():
            if str(item.get("voice_id") or "") == voice_id:
                name = str(item.get("name") or "").strip()
                if name:
                    return name if len(name) <= 64 else name[:64]
        return voice_id if len(voice_id) <= 64 else voice_id[:64]

    # ---- request path ----------------------------------------------------
    def synthesize(self, model_alias: str, voice: str, text: str, settings: dict | None = None, language: str | None = None, provider_hint: str | None = None, route_mode: str = "auto", dictionary_ids: list[str] | None = None, effects: dict | None = None) -> tuple[bytes, str]:
        model = MODEL_ALIASES[model_alias.lower().strip()]
        commercial_model = model_alias.lower().strip() == OFFICIAL_COMMERCIAL_MODEL
        settings = settings or {}
        minimax_model_selected = model in MINIMAX_MODEL_IDS
        provider = "elevenlabs"
        model_id = model
        lang = language
        text = normalize_audio_tags(text)
        tags_present = has_audio_tags(text)
        non_official_provider = (
            provider_hint in ("minimax", "capcut")
            or minimax_model_selected
            or model == CAPCUT_MODEL
        )
        # 语音-官方 speaks on Fish Audio while the ElevenLabs pool is empty.
        # Every selectable voice must have a Fish reference; a missing sample
        # is an outage to report, never a reason to serve official traffic
        # through the third-party route.
        if (
            route_mode == "official"
            and not non_official_provider
            and self.cfg.fish_ready
            and not self.cfg.official_keys
        ):
            fish_target = self.fish_reference(voice)
            if fish_target:
                if effects:
                    raise SpeechInputError(
                        "音频效果暂时用不了：Fish 官方通道不支持效果链，去掉音频效果再试"
                    )
                dictionaries = self.fish_pronunciation_dictionaries(dictionary_ids)
                fish_account, fish_reference = fish_target
                lang = fish_text_language(text, lang)
                key = hashlib.sha256(
                    "\x00".join(
                        (
                            "fish",
                            fish_account.model or self.cfg.fish_model,
                            fish_account.latency,
                            fish_account.account_id,
                            fish_reference,
                            text,
                            lang or "",
                            json.dumps(settings or {}, sort_keys=True, ensure_ascii=False),
                            json.dumps(dictionaries, sort_keys=True, ensure_ascii=False),
                        )
                    ).encode()
                ).hexdigest()
                cached = self.cache_get(key)
                if cached:
                    return cached, "fish-cache"
                if not self.slots.acquire(timeout=self.cfg.queue_wait):
                    raise Busy("server busy: too many pending speech requests")
                try:
                    cached = self.cache_get(key)
                    if cached:
                        return cached, "fish-cache"
                    data = self.fish_speak(
                        voice,
                        fish_account,
                        fish_reference,
                        text,
                        lang,
                        settings,
                        dictionaries,
                    )
                    self.cache_put(key, data)
                    return data, "fish"
                finally:
                    self.slots.release()
            raise FishVoiceUnavailable()
        official_state = self.official_voice_state(voice)
        official_voice = official_state == "official" and not non_official_provider
        # A pronunciation dictionary exists only on the official account, so
        # asking for one is a request for the official route. Saying so here
        # beats letting the third-party route ignore it and return audio that
        # reads the word the wrong way.
        if dictionary_ids and non_official_provider:
            raise SpeechInputError(
                "发音词典只能用在 语音-官方 分组的官方音色上：这个音色是 MiniMax / CapCut 音色，"
                "换一个官方音色，或把发音词典去掉再试"
            )
        if dictionary_ids and official_state == "not_official" and route_mode != "vibi":
            shown = self.voice_label(voice)
            raise SpeechInputError(
                f"「{shown}」不是官方账号的音色，发音词典只能用在官方音色上。"
                "换一个官方音色，或把发音词典去掉再试"
            )
        if route_mode == "official":
            if non_official_provider:
                shown = self.voice_label(voice)
                raise SpeechInputError(
                    "这个音色不是官方音色（MiniMax / CapCut 音色不能走官方通道），"
                    f"「{shown}」请改用 语音-第三方"
                )
            # 语音-官方 / 语音-智能 sell only what the official account can
            # speak. This used to fall back to Vibi for a voice the account
            # lacks, which billed the official price for the cheaper third-party
            # engine and quietly kept the third-party channel in the mix. The
            # third-party group is the clearance channel now, so point there.
            # `unknown` (account listing unavailable) still goes through: the
            # speech call is the authority in that case.
            if official_state == "not_official":
                shown = self.voice_label(voice)
                # Only the site's own presets are known to work on the
                # third-party route. An id pasted from the ElevenLabs website
                # fails there too, so sending the user to switch groups just
                # trades one error for another.
                in_site = any(
                    str(item.get("voice_id") or "") == voice
                    for item in self.cfg.voice_catalog()
                )
                # An id from elevenlabs.io is usually a shared-library voice.
                # The account can speak it without adding it, so ask the library
                # before rejecting: the key is official, the user is right.
                shared_state = "skipped"
                shared: dict = {}
                if not in_site and len(voice) >= OFFICIAL_SHARED_VOICE_MIN_ID:
                    shared_state, shared = self.official_shared_voice_state(voice)
                if shared_state == "library":
                    official_state = "official"
                    official_voice = not non_official_provider
                    LOG.info(
                        "official shared-library voice accepted: %s (%s)",
                        voice,
                        shared.get("name") or "unnamed",
                    )
                elif shared_state == "commercial":
                    name = shared.get("name") or shown
                    rate = shared.get("rate") or 0
                    if commercial_model and rate <= OFFICIAL_COMMERCIAL_MAX_RATE:
                        official_state = "official"
                        official_voice = not non_official_provider
                        LOG.info(
                            "official commercial library voice accepted on %s: %s (rate %s)",
                            OFFICIAL_COMMERCIAL_MODEL,
                            voice,
                            rate,
                        )
                    elif rate <= OFFICIAL_COMMERCIAL_MAX_RATE:
                        raise SpeechInputError(
                            f"「{name}」是 ElevenLabs 音色库里作者上传的音色，"
                            f"作者给它标了「商用额外收费」（约普通音色的 {rate:g} 倍），"
                            f"普通模型按普通价格收费，承担不了这笔额外费用。"
                            f"要用它请把模型换成 {OFFICIAL_COMMERCIAL_MODEL}"
                            f"（按普通价格的 {OFFICIAL_COMMERCIAL_MAX_RATE:g} 倍收费），"
                            "换模型后就能直接用。"
                        )
                    else:
                        raise SpeechInputError(
                            f"「{name}」是 ElevenLabs 音色库里作者上传的音色，"
                            f"作者给它标了「商用额外收费」（约普通音色的 {rate:g} 倍），"
                            f"比本站商用模型 {OFFICIAL_COMMERCIAL_MODEL} 覆盖的 "
                            f"{OFFICIAL_COMMERCIAL_MAX_RATE:g} 倍还高，收了也不够付给作者，"
                            "所以这个音色用不了。换一个普通音色就行："
                            "Stacy、Sage、Yun、Yu、Jason、Evan 都能直接用。"
                        )
                elif shared_state == "missing":
                    raise SpeechInputError(
                        f"「{shown}」这个编号在 ElevenLabs 官方音色库里也找不到："
                        "可能已经下架，或者复制的时候少了几位。"
                        "回 ElevenLabs 网站重新复制完整的一串再试；不想折腾就换本站官方音色，"
                        "比如 Sarah、Bella、Laura、Adam，都能直接用。"
                    )
                elif shared_state == "unknown":
                    # The library could not be read right now. The speech call
                    # is the authority; a real 404 there still explains itself.
                    LOG.info("official library unreadable for %s; asking upstream", voice)
                elif in_site:
                    raise SpeechInputError(
                        f"「{shown}」不是官方账号的音色，这个分组只合成官方音色。"
                        "要用它请把令牌分组换成 语音-第三方（清仓免费）。"
                    )
                else:
                    raise SpeechInputError(
                        f"「{shown}」不是官方账号的音色（本站音色列表里也没有这个编号），"
                        "这个分组只合成官方音色。请换一个本站的官方音色，比如 Sarah、Adam、Bella。"
                    )
            direct_official = True
            # The gate used to be a hardcoded three models, which contradicted
            # the account: GET /v1/models lists nine speech engines, and the
            # site already advertises several of them in this group. Ask the
            # account instead of keeping a second, staler list here. When the
            # listing cannot be read, let the speech call itself decide —
            # rejecting on an unknown list would fail a model that works.
            # The listing is empty when it cannot be read; `official_models`
            # never raises and never lets a failed read reject the request.
            available = self.official_models()
            if direct_official and available and model not in available:
                raise SpeechInputError(
                    f"该模型不支持官方音色（语音-官方 分组的可用模型："
                    f"{'、'.join(sorted(available))}）"
                )
        elif route_mode == "vibi":
            if dictionary_ids:
                raise SpeechInputError(
                    "发音词典只能在 语音-官方 分组使用：这个分组走第三方通道，词典里的规则不会生效。"
                    "要用词典请把令牌分组换成 语音-官方"
                )
            # The group promises no tag support, so drop the tags and speak the
            # rest. Rejecting the request costs the user the whole message over
            # a stage direction they did not know was special.
            if tags_present:
                text = strip_audio_tags(text)
                tags_present = False
            # Vibi mirrors the ElevenLabs library, so the same voice ids work on
            # both paths. The route used to reject every id the official
            # account also knows, which locked out the Chinese presets (Nina,
            # 珊珊, …) — the exact voices a Chinese user picks. The calling
            # group decides the price, not the voice: let Vibi answer, and only
            # a real "this id is unknown" comes back as an error.
            direct_official = False
        elif route_mode == "auto":
            direct_official = official_voice
            if (
                direct_official
                and not self.cfg.official_always_direct
                and self.cfg.official_tag_routing
            ):
                # Tags need the official engine; plain text stays on Vibi when
                # the same voice exists there (the 21 premade ids).
                direct_official = tags_present or self.official_only_voice(voice)
        else:
            raise SpeechInputError("invalid route")
        if dictionary_ids:
            # Only the official account knows dictionaries; auto mode has to
            # pick it or the rule set is silently dropped.
            direct_official = True
        if direct_official:
            validate_official_speech_text(text, model)
        elif route_mode == "auto" and tags_present:
            # A Chinese voice cannot act on a delivery tag, but dropping the
            # tag keeps the words; a 400 throws away the whole request.
            text = strip_audio_tags(text)
        clone = None if direct_official else self.voice_profile(voice)
        if provider_hint == "capcut" or model == CAPCUT_MODEL:
            if model == CAPCUT_MODEL and provider_hint not in (None, "", "capcut"):
                raise SpeechInputError("CapCut models require the CapCut provider")
            if minimax_model_selected:
                raise SpeechInputError("MiniMax models require the MiniMax provider")
            # CapCut voices are numeric like MiniMax system voices, so the
            # caller's explicit provider wins over the shape heuristic.
            provider = "capcut"
            model_id = CAPCUT_MODEL
            defaults = {"speed": 1.0, "pitch": 0}
            settings = {
                key: value
                for key, value in settings.items()
                if key in CAPCUT_SETTINGS and value != defaults.get(key)
            }
        elif (
            minimax_model_selected
            or provider_hint == "minimax"
            or clone
            or CLONE_ID_RE.match(voice)
            or voice.startswith(GENVOICE_VOICE_PREFIX)
            or SYSTEM_VOICE_RE.match(voice)
        ):
            if provider_hint == "elevenlabs" and minimax_model_selected:
                raise SpeechInputError("MiniMax models require the MiniMax provider")
            # Voices created through the voice-cloning API and the numeric
            # MiniMax system voices belong to the MiniMax provider, regardless
            # of the ElevenLabs-style model name the client asked for.
            provider = MINIMAX_PROVIDER
            # Preserve the actual selected Vibi MiniMax model. Older callers
            # using an ElevenLabs alias with a cloned/system MiniMax voice still
            # use the configured legacy default model.
            model_id = model if minimax_model_selected else self.cfg.minimax_model
            if not lang:
                lang = language_code_for(
                    str((clone or {}).get("language_tag") or ""), self.cfg.language
                )
            # MiniMax reads the text in the language it is told. A clone tagged
            # English turns Chinese text into a short mumble, so the script of
            # the text wins over the voice's tag.
            if re.search(r"[぀-ヿ]", text):
                lang = "ja"
            elif re.search(r"[가-힯]", text):
                lang = "ko"
            elif re.search(r"[一-鿿]", text) and lang not in ("zh", "yue", "ja"):
                lang = "zh"
            # MiniMax cannot use the ElevenLabs knobs, but speed applies to
            # both providers. Drop values that equal the provider defaults so
            # an untouched studio request behaves exactly like before.
            defaults = {"speed": 1.0, "pitch": 0, "vol": 1.0}
            settings = {
                key: value
                for key, value in settings.items()
                if key in MINIMAX_SETTINGS and value != defaults.get(key)
            }
        if provider == "elevenlabs" and model_id in ENGLISH_ONLY_MODELS:
            if lang and lang.lower() != "en":
                raise SpeechInputError("This model supports English only; select language en or a multilingual model")
            lang = "en"
        if direct_official and provider == "elevenlabs":
            # Only a readable listing may reject a model: an empty set means
            # the account could not be asked, and the speech call itself decides.
            available_models = self.official_models()
            if available_models and model_id not in available_models:
                raise OfficialAPIError(400)
            try:
                voice_metadata = self.official_voice(voice)
            except OfficialAPIError:
                # The detail is only the cache key's revision. Waiting out its
                # timeout would keep a working synthesis from running.
                voice_metadata = {}
            official_language = lang
            if model_id == "eleven_multilingual_v2":
                official_language = None
            official_settings = {
                key: value
                for key, value in settings.items()
                if key in OFFICIAL_ELEVENLABS_VOICE_SETTINGS
            }
            official_settings = snap_v3_stability(model_id, official_settings) or {}
            dictionary_fingerprint = self.client.official_dictionary_fingerprint(
                dictionary_ids
            )
            effects_json = (
                json.dumps(effects, sort_keys=True, separators=(",", ":"))
                if effects
                else ""
            )
            key = self._official_cache_key(
                model_id,
                voice,
                text,
                official_settings,
                official_language,
                self.official_voice_revision(voice_metadata),
                dictionary_fingerprint,
                effects_json,
            )
            cached = self.cache_get(key)
            if cached:
                return cached, "official-elevenlabs-cache"
            speech_keys = self.official_budget_check(len(text), voice)
            if not self.slots.acquire(timeout=self.cfg.queue_wait):
                raise Busy("server busy: too many pending speech requests")
            try:
                cached = self.cache_get(key)
                if cached:
                    return cached, "official-elevenlabs-cache"
                data = self.client.official_speech(
                    model_id,
                    voice,
                    text,
                    official_settings,
                    official_language,
                    speech_keys[0] if speech_keys else None,
                    dictionary_ids,
                    effects,
                    order=tuple(speech_keys),
                )
                self.cache_put(key, data)
                self.official_budget_add(len(text))
                return data, "official-elevenlabs"
            finally:
                self.slots.release()

        if effects:
            # Effects are official-route post-processing. Falling through here
            # would return audio without the requested effect, so refuse the
            # request instead of quietly ignoring it.
            raise SpeechInputError(
                "音频效果（audio_effects）只支持官方通道的音色：请改用 语音-官方 分组里的官方音色再试"
            )
        # clone_strength is a new official-only override. Keep the existing
        # Vibi request body unchanged for every non-allowlisted voice.
        if provider == "elevenlabs" and "clone_strength" in settings:
            settings = {
                key: value for key, value in settings.items() if key != "clone_strength"
            }
        lang = lang or self.cfg.language
        target, supplier_voice = self.supplier_voice(provider, voice)
        parts = [provider, model_id, voice, lang, text, json.dumps(settings, sort_keys=True, separators=(",", ":"))]
        if target is self.cfg.genvoice:
            parts.extend(("genvoice", self.cfg.genvoice_cache_id))
        key = hashlib.sha256("\x00".join(parts).encode()).hexdigest()

        cached = self.cache_get(key)
        if cached:
            return cached, "cache"

        if not self.slots.acquire(timeout=self.cfg.queue_wait):
            raise Busy("server busy: too many pending speech requests")
        try:
            cached = self.cache_get(key)  # another request may have filled it
            if cached:
                return cached, "cache"
            if target is self.cfg.genvoice:
                data, source = self.generate(provider, model_id, supplier_voice, text, settings, lang, upstream=target)
            else:
                data, source = self.generate(provider, model_id, supplier_voice, text, settings, lang)
            self.cache_put(key, data)
            return data, source
        finally:
            self.slots.release()

    def synthesize_official_stream(
        self,
        model_alias: str,
        voice: str,
        text: str,
        settings: dict | None = None,
        language: str | None = None,
        provider_hint: str | None = None,
        route_mode: str = "auto",
        dictionary_ids: list[str] | None = None,
        effects: dict | None = None,
    ):
        """Open an official streaming synthesis, or decline to stream.

        Returns None when the request is not for the official route (a
        third-party provider or group, or a voice the official account does
        not hold): the caller then falls back to buffered synthesize(), so
        every group that cannot stream keeps today's behavior. Raises the
        same error types synthesize raises when the official route itself
        refuses.

        Returns (open response, mime, finish). finish() must run exactly once
        when streaming ends — it frees the concurrency slot and settles the
        monthly budget; the upstream generated the audio whether or not the
        listener stayed until the end.
        """
        model = MODEL_ALIASES.get(model_alias.lower().strip())
        if model is None:
            return None
        minimax_model_selected = model in MINIMAX_MODEL_IDS
        non_official_provider = (
            provider_hint in ("minimax", "capcut")
            or minimax_model_selected
            or model == CAPCUT_MODEL
        )
        if non_official_provider or route_mode == "vibi":
            return None
        if self.cfg.fish_ready and not self.cfg.official_keys:
            if effects:
                raise SpeechInputError(
                    "音频效果暂时用不了：Fish 官方通道不支持效果链，去掉音频效果再试"
                )
            text = normalize_audio_tags(text)
            validate_official_speech_text(text, model)
            dictionaries = self.fish_pronunciation_dictionaries(dictionary_ids)
            target = self.fish_reference(voice)
            if not target:
                raise FishVoiceUnavailable()
            account, reference_id = target
            lang = fish_text_language(text, language)
            if not self.slots.acquire(timeout=self.cfg.queue_wait):
                raise Busy("server busy: too many pending speech requests")
            account_slot = None
            try:
                for attempt in (0, 1):
                    account_slot = self.fish_account_slots.get(account.account_id)
                    if account_slot is not None and not account_slot.acquire(
                        timeout=self.cfg.queue_wait
                    ):
                        raise Busy("server busy: too many pending speech requests")
                    try:
                        response = self.client.fish_open_speech(
                            account,
                            reference_id,
                            text,
                            lang,
                            settings,
                            dictionaries,
                        )
                        break
                    except FishAPIError as exc:
                        if account_slot is not None:
                            account_slot.release()
                            account_slot = None
                        if attempt or exc.status not in (401, 402, 403, 404):
                            raise
                        self.fish_drop(voice, account)
                        target = self.fish_reference(voice, account.account_id)
                        if not target or (target[0].account_id, target[1]) == (
                            account.account_id,
                            reference_id,
                        ):
                            raise
                        account, reference_id = target
                else:
                    raise FishAPIError(502)
            except Exception:
                self.slots.release()
                raise
            mime = (response.headers.get("Content-Type") or "").lower()
            if not mime.startswith("audio/"):
                response.close()
                if account_slot is not None:
                    account_slot.release()
                self.slots.release()
                raise FishAPIError(502)
            settled = False

            def finish_fish() -> None:
                nonlocal settled
                if settled:
                    return
                settled = True
                response.close()
                if account_slot is not None:
                    account_slot.release()
                self.slots.release()

            return response, mime, finish_fish
        if self.official_voice_state(voice) == "not_official":
            # The buffered auto route serves this voice through Vibi.
            return None
        text = normalize_audio_tags(text)
        validate_official_speech_text(text, model)
        if model in ENGLISH_ONLY_MODELS:
            if language and language.lower() != "en":
                raise SpeechInputError(
                    "This model supports English only; select language en or a multilingual model"
                )
            language = "en"
        # The speech call itself decides when the model listing is unreadable.
        available = self.official_models()
        if available and model not in available:
            raise SpeechInputError(
                f"该模型不支持官方音色（语音-官方 分组的可用模型："
                f"{'、'.join(sorted(available))}）"
            )
        speech_keys = self.official_budget_check(len(text), voice)
        if not self.slots.acquire(timeout=self.cfg.queue_wait):
            raise Busy("server busy: too many pending speech requests")
        try:
            official_settings = {
                key: value
                for key, value in (settings or {}).items()
                if key in OFFICIAL_ELEVENLABS_VOICE_SETTINGS
            }
            official_settings = snap_v3_stability(model, official_settings) or {}
            response, _used_key = self.client.official_speech_stream(
                model,
                voice,
                text,
                official_settings,
                language,
                speech_keys[0] if speech_keys else None,
                dictionary_ids,
                effects,
                order=tuple(speech_keys),
            )
        except OfficialAPIError as exc:
            self.slots.release()
            if is_voice_access_denied_detail(exc.detail):
                self.client.mark_voice_verification(voice)
            raise
        except Exception:
            self.slots.release()
            raise
        mime = (response.headers.get("Content-Type") or "").lower()
        if not mime.startswith("audio/"):
            response.close()
            self.slots.release()
            raise OfficialAPIError(502)
        self.client.clear_voice_verification(voice)

        settled = False

        def finish() -> None:
            nonlocal settled
            if settled:
                return
            settled = True
            self.slots.release()
            self.official_budget_add(len(text))

        return response, mime, finish

    def synthesize_official_with_timestamps(
        self,
        model_alias: str,
        voice: str,
        text: str,
        output_format: str = OFFICIAL_ELEVENLABS_OUTPUT_FORMAT,
        settings: dict | None = None,
        language: str | None = None,
        dictionary_ids: list[str] | None = None,
        effects: dict | None = None,
    ) -> dict:
        """Official ElevenLabs /with-timestamps synthesis returning JSON."""
        model = MODEL_ALIASES.get(model_alias.lower().strip())
        if model is None or model in MINIMAX_MODEL_IDS or model == CAPCUT_MODEL:
            raise SpeechInputError(
                f"with-timestamps 只支持官方 ElevenLabs 模型，不支持 {model_alias!r}"
            )
        if self.cfg.fish_ready and not self.cfg.official_keys:
            if effects:
                raise SpeechInputError(
                    "音频效果暂时用不了：Fish 官方通道不支持效果链，去掉音频效果再试"
                )
            text = normalize_audio_tags(text)
            validate_official_speech_text(text, model)
            dictionaries = self.fish_pronunciation_dictionaries(dictionary_ids)
            target = self.fish_reference(voice)
            if not target:
                raise FishVoiceUnavailable()
            account, reference_id = target
            lang = fish_text_language(text, language)
            if not self.slots.acquire(timeout=self.cfg.queue_wait):
                raise Busy("server busy: too many pending speech requests")
            try:
                for attempt in (0, 1):
                    slot = self.fish_account_slots.get(account.account_id)
                    if slot is not None and not slot.acquire(timeout=self.cfg.queue_wait):
                        raise Busy("server busy: too many pending speech requests")
                    try:
                        return self.client.fish_speech_with_timestamps(
                            account,
                            reference_id,
                            text,
                            lang,
                            settings,
                            dictionaries,
                        )
                    except FishAPIError as exc:
                        if attempt or exc.status not in (401, 402, 403, 404):
                            raise
                        self.fish_drop(voice, account)
                        target = self.fish_reference(voice, account.account_id)
                        if not target or (target[0].account_id, target[1]) == (
                            account.account_id,
                            reference_id,
                        ):
                            raise
                        account, reference_id = target
                    finally:
                        if slot is not None:
                            slot.release()
                raise FishAPIError(502)
            finally:
                self.slots.release()
        if self.official_voice_state(voice) == "not_official":
            raise SpeechInputError(
                "with-timestamps 仅支持官方通道的音色：请使用 语音-官方 分组里的音色"
            )
        text = normalize_audio_tags(text)
        validate_official_speech_text(text, model)
        if model in ENGLISH_ONLY_MODELS:
            if language and language.lower() != "en":
                raise SpeechInputError(
                    "This model supports English only; select language en or a multilingual model"
                )
            language = "en"
        available = self.official_models()
        if available and model not in available:
            raise SpeechInputError(
                f"该模型不支持官方音色（语音-官方 分组的可用模型："
                f"{'、'.join(sorted(available))}）"
            )
        speech_keys = self.official_budget_check(len(text), voice)
        if not self.slots.acquire(timeout=self.cfg.queue_wait):
            raise Busy("server busy: too many pending speech requests")
        try:
            official_settings = {
                key: value
                for key, value in (settings or {}).items()
                if key in OFFICIAL_ELEVENLABS_VOICE_SETTINGS
            }
            official_settings = snap_v3_stability(model, official_settings) or {}
            result, _used_key = self.client.official_speech_with_timestamps(
                model,
                voice,
                text,
                output_format or OFFICIAL_ELEVENLABS_OUTPUT_FORMAT,
                official_settings,
                language,
                speech_keys[0] if speech_keys else None,
                dictionary_ids,
                effects,
                order=tuple(speech_keys),
            )
            self.official_budget_add(len(text))
            return result
        finally:
            self.slots.release()

    def official_ws_target(
        self,
        model_alias: str,
        voice: str,
        dictionary_ids: list[str] | None = None,
    ) -> dict:
        """Resolve an official WebSocket stream-input target and pooled key."""
        self.require_elevenlabs_feature("流式 WebSocket 合成")
        model = MODEL_ALIASES.get((model_alias or "eleven-flash-v2.5").lower().strip())
        if model is None or model in MINIMAX_MODEL_IDS or model == CAPCUT_MODEL:
            raise SpeechInputError(
                f"stream-input 只支持官方 ElevenLabs 模型，不支持 {model_alias!r}"
            )
        if self.official_voice_state(voice) == "not_official":
            raise SpeechInputError(
                "stream-input WebSocket 仅支持官方通道的音色：请使用 语音-官方 分组里的音色"
            )
        if not self.client.official_keys:
            raise OfficialAPIError(503)
        speech_keys = self.official_budget_check(100, voice)
        preferred = speech_keys[0] if speech_keys else self.client.official_voice_key(voice)
        chosen = self.client.pick_official_key(
            prefer=preferred,
            order=tuple(speech_keys),
        )
        upstream_voice = self.client.official_voice_for(chosen, voice)
        locators = self.client.official_dictionary_locators(dictionary_ids, chosen)
        base = self.cfg.official.base_url.rstrip("/")
        if base.startswith("https://"):
            ws_base = "wss://" + base[len("https://"):]
        elif base.startswith("http://"):
            ws_base = "ws://" + base[len("http://"):]
        else:
            ws_base = base
        return {
            "ws_url": f"{ws_base}/v1/text-to-speech/{urllib.parse.quote(upstream_voice, safe='')}/stream-input",
            "xi_api_key": chosen,
            "model_id": model,
            "upstream_voice_id": upstream_voice,
            "dictionary_locators": locators,
        }

    # Pronunciation dictionaries are kept next to the key pool that holds the
    # upstream objects, so the handlers delegate instead of duplicating rules.
    def official_dictionary_create(
        self, dictionary_id: str, name: str, rules: object
    ) -> dict:
        if self.cfg.fish_ready and not self.cfg.official_keys:
            # The site database owns the rules; Fish receives them inline with
            # each speech request, so there is no upstream object to create.
            return {"ok": True, "provider": "fish"}
        return self.client.official_dictionary_create(dictionary_id, name, rules)

    def official_dictionary_update(
        self, dictionary_id: str, name: str | None, rules: object
    ) -> dict:
        if self.cfg.fish_ready and not self.cfg.official_keys:
            return {"ok": True, "provider": "fish"}
        return self.client.official_dictionary_update(dictionary_id, name, rules)

    def official_dictionary_archive(self, dictionary_id: str) -> dict:
        if self.cfg.fish_ready and not self.cfg.official_keys:
            return {"ok": True, "provider": "fish"}
        return self.client.official_dictionary_archive(dictionary_id)

    # The curated community-voice pool lives on the account like a clone, so
    # these stay next to the pool bookkeeping in the client.
    def official_library_quota(self) -> dict:
        return self.client.official_library_quota()

    def official_library_search(
        self, query: str, page: int, language: str, gender: str
    ) -> dict:
        return self.client.official_library_search(query, page, language, gender)

    def official_voice_from_library(
        self, public_owner_id: str, shared_voice_id: str, name: str
    ) -> dict:
        return self.client.official_voice_from_library(
            public_owner_id, shared_voice_id, name
        )

    def official_voice_delete(self, voice_id: str) -> dict:
        return self.client.official_voice_delete(voice_id)


class Busy(Exception):
    pass


class SpeechInputError(ValueError):
    pass


class Handler(BaseHTTPRequestHandler):
    server_version = "vibi-tts"
    protocol_version = "HTTP/1.1"

    @property
    def app(self) -> Server:
        return self.server.app  # type: ignore[attr-defined]

    def dubbing_jobs(self, target=None, job_id: str = ""):
        from vibi_jobs import DubbingJobManager, JOB_ID_RE

        root = self.app.cfg.cache_dir.parent / "voice-jobs"
        genvoice_dir = root / "genvoice"
        use_genvoice = target is self.app.cfg.genvoice or bool(
            JOB_ID_RE.fullmatch(job_id) and (genvoice_dir / (job_id + ".json")).is_file()
        )
        if use_genvoice and not self.app.cfg.genvoice.configured:
            raise ValueError("Dubbing supplier is unavailable")
        attr = "genvoice_dubbing_jobs" if use_genvoice else "voice_jobs"
        with self.server.voice_jobs_lock:
            manager = getattr(self.server, attr, None)
            if manager is None:
                manager = DubbingJobManager(
                    self.app.cfg.genvoice if use_genvoice else self.app.cfg.primary,
                    self.app.client, genvoice_dir if use_genvoice else root,
                    ffprobe=env("FFPROBE_BINARY", "ffprobe"),
                )
                setattr(self.server, attr, manager)
            return manager

    def handle_owned_dubbing(self, route: str) -> bool:
        """Internal-only transfer jobs; the gateway owns public authorization."""
        prefix = "/v1/voice-jobs/dubbing"
        if route != prefix and not route.startswith(prefix + "/"):
            return False
        from vibi_jobs import DubbingJobError, MAX_SOURCE_BYTES

        try:
            tail = route[len(prefix):].strip("/")
            parts = tail.split("/") if tail else []
            if self.command == "POST" and not parts:
                content_type = self.headers.get("Content-Type", "")
                if not content_type.lower().startswith("multipart/form-data"):
                    raise DubbingJobError(400, "invalid_body", "multipart/form-data required")
                body = self.body_bytes(MAX_SOURCE_BYTES + (1 << 20))
                if body is None:
                    raise DubbingJobError(413, "file_too_large", "The site supports dubbing uploads up to 64 MiB")
                message = BytesParser(policy=policy.default).parsebytes(
                    ("Content-Type: " + content_type + "\r\nMIME-Version: 1.0\r\n\r\n").encode() + body
                )
                if not message.is_multipart():
                    raise DubbingJobError(400, "invalid_body", "Invalid multipart boundary")
                fields = {}
                upload = None
                for part in message.iter_parts():
                    name = part.get_param("name", header="content-disposition")
                    if not isinstance(name, str) or name in fields:
                        raise DubbingJobError(400, "invalid_body", "Duplicate or invalid multipart field")
                    data = part.get_payload(decode=True) or b""
                    if part.get_filename() is not None:
                        if name != "file" or upload is not None:
                            raise DubbingJobError(400, "invalid_file", "Upload exactly one source file")
                        upload = (data, part.get_filename(), part.get_content_type())
                    else:
                        if len(data) > 8192:
                            raise DubbingJobError(400, "invalid_field", "Upload metadata is too large")
                        fields[name] = data.decode("utf-8")
                if upload is None:
                    raise DubbingJobError(400, "invalid_file", "A source file is required")
                data, filename, mime_type = upload
                target, voice_id = self.app.supplier_voice(fields.get("provider", "minimax"), fields.get("voice_id", ""))
                result = self.dubbing_jobs(target).submit(
                    io.BytesIO(data), file_size=len(data), filename=filename,
                    content_type=mime_type,
                    source_language=fields.get("source_language", ""),
                    target_language=fields.get("target_language", ""),
                    provider=fields.get("provider", "minimax"),
                    voice_id=voice_id,
                )
                self.send_json(202, result)
            elif self.command in ("GET", "HEAD") and len(parts) == 1:
                self.send_json(200, self.dubbing_jobs(job_id=parts[0]).get(parts[0]))
            elif self.command in ("GET", "HEAD") and len(parts) == 2 and parts[1] in ("audio", "srt"):
                mime_type, data = self.dubbing_jobs(job_id=parts[0]).file(parts[0], parts[1])
                self.send_bytes(200, mime_type, data)
            elif self.command == "DELETE" and len(parts) == 1:
                self.dubbing_jobs(job_id=parts[0]).delete(parts[0])
                self.send_json(200, {"deleted": True})
            elif self.command == "POST" and len(parts) == 2 and parts[1] == "retry":
                self.send_json(202, self.dubbing_jobs(job_id=parts[0]).retry(parts[0]))
            else:
                self.send_error_json(404, "Dubbing job route not found")
        except DubbingJobError as exc:
            self.send_error_json(exc.status, str(exc))
        except (OSError, UnicodeDecodeError, ValueError):
            self.send_error_json(400, "Invalid dubbing upload")
        return True

    def log_message(self, fmt: str, *args) -> None:  # noqa: A003
        LOG.info("%s - %s", self.address_string(), fmt % args)

    def send_json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        if status >= 400:
            self.close_connection = True
            self.send_header("Connection", "close")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def send_error_json(self, status: int, message: str, code: str = "") -> None:
        error = {"message": message, "type": "upstream_error"}
        if code:
            error["code"] = code
        self.send_json(status, {"error": error})

    def send_error_code(self, status: int, code: str, message: str) -> None:
        # The official-clone routes carry a machine code the gateway branches
        # on; every other route keeps the original error body.
        self.send_json(status, {"error": {"message": message, "code": code}})

    def handle_official_clone(self, route: str) -> bool:
        """Internal-only official clone routes; the gateway owns the users."""
        prefix = "/v1/official-clones"
        if route != prefix and not route.startswith(prefix + "/"):
            return False
        tail = route[len(prefix):].strip("/")
        parts = tail.split("/") if tail else []
        query = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)

        def one(name: str) -> str:
            return ((query.get(name) or [""])[0]).strip()

        team = one("team")
        try:
            if team and not OFFICIAL_TEAM_RE.fullmatch(team):
                raise OfficialCloneError(400, "bad_request", "invalid team")
            if self.command in ("GET", "HEAD") and parts == ["quota"]:
                # The gateway gates and stows on this answer, so it must
                # describe the account a new clone would land on, not
                # whichever account the round-robin happens to read.
                self.send_json(
                    200, self.app.official_clone_quota(self.app.official_clone_key(team))
                )
            elif self.command == "POST" and not parts:
                try:
                    length = int(self.headers.get("Content-Length") or 0)
                except ValueError:
                    length = 0
                if length > MAX_VOICE_UPLOAD:
                    raise OfficialCloneError(
                        413,
                        "bad_request",
                        f"voice sample must be smaller than {MAX_VOICE_UPLOAD // (1 << 20)}MB",
                    )
                if length <= 0:
                    raise OfficialCloneError(400, "bad_request", "audio body is required")
                sample = self.rfile.read(length)
                self.send_json(
                    200,
                    self.app.official_clone_create(
                        one("name"),
                        one("filename"),
                        self.headers.get("Content-Type") or "",
                        sample,
                        {
                            "language": one("language"),
                            "gender": one("gender"),
                            "accent": one("accent"),
                        },
                        team,
                    ),
                )
            elif self.command == "POST" and parts == ["keep-all"]:
                pairs = None
                if int(self.headers.get("Content-Length") or 0) > 0:
                    body = self.body_bytes(MAX_BODY)
                    payload = json.loads(body) if body is not None else None
                    if not isinstance(payload, dict) or not isinstance(
                        payload.get("voices", []), list
                    ):
                        raise OfficialCloneError(400, "bad_request", "invalid request body")
                    pairs = payload.get("voices")
                self.send_json(200, self.app.official_clone_keep_all(pairs))
            elif self.command == "POST" and parts == ["fingerprint-all"]:
                limit = 20
                if int(self.headers.get("Content-Length") or 0) > 0:
                    body = self.body_bytes(MAX_BODY)
                    payload = json.loads(body) if body is not None else None
                    if not isinstance(payload, dict):
                        raise OfficialCloneError(400, "bad_request", "invalid request body")
                    try:
                        limit = max(0, min(int(payload.get("limit", limit)), 200))
                    except (TypeError, ValueError):
                        raise OfficialCloneError(400, "bad_request", "invalid limit") from None
                self.send_json(200, self.app.official_fingerprint_all(limit))
            elif self.command in ("GET", "HEAD") and len(parts) == 2 and parts[1] == "voiceprint":
                self.send_json(200, self.app.official_voiceprint_report(parts[0]))
            elif (
                self.command == "POST"
                and len(parts) == 2
                and parts[1] in ("restore", "stow", "rename", "keep", "fingerprint")
            ):
                payload = {}
                if int(self.headers.get("Content-Length") or 0) > 0:
                    body = self.body_bytes(MAX_BODY)
                    if body is None:
                        raise OfficialCloneError(400, "bad_request", "invalid request body")
                    payload = json.loads(body)
                    if not isinstance(payload, dict):
                        raise OfficialCloneError(
                            400, "bad_request", "request body must be a JSON object"
                        )
                if parts[1] == "restore":
                    result = self.app.official_clone_restore(
                        parts[0], payload.get("name") or "", team
                    )
                elif parts[1] == "keep":
                    result = self.app.official_clone_keep(
                        parts[0], str(payload.get("upstream_voice_id") or "")
                    )
                elif parts[1] == "fingerprint":
                    result = self.app.official_fingerprint(
                        parts[0],
                        str(payload.get("upstream_voice_id") or ""),
                        force=payload.get("force") is True,
                    )
                elif parts[1] == "rename":
                    result = self.app.official_clone_rename(
                        parts[0],
                        str(payload.get("upstream_voice_id") or ""),
                        payload.get("name") or "",
                    )
                else:
                    result = self.app.official_clone_stow(
                        parts[0], str(payload.get("upstream_voice_id") or "")
                    )
                self.send_json(200, result)
            elif self.command == "DELETE" and len(parts) == 1:
                self.send_json(
                    200,
                    self.app.official_clone_delete(parts[0], one("upstream_voice_id")),
                )
            else:
                self.send_error_code(404, "not_found", "not found")
        except OfficialCloneError as exc:
            self.send_error_code(exc.status, exc.code, str(exc))
        except OfficialAPIError as exc:
            LOG.warning(
                "official clone %s failed: status=%s", route, exc.status or "transport"
            )
            if exc.status in (400, 422):
                # The provider rejected the sample itself (too short, bad
                # format); that is the caller's to fix, not an outage.
                self.send_error_code(400, "bad_request", str(exc))
            else:
                self.send_error_code(502, "upstream_error", str(exc))
        except (ValueError, UnicodeDecodeError):
            self.send_error_code(400, "bad_request", "invalid JSON body")
        except (RuntimeError, OSError) as exc:
            # The voiceprint scorer or the disk under a bundle.
            LOG.warning("official clone %s failed: %s", route, exc)
            self.send_error_code(502, "upstream_error", str(exc))
        return True

    def handle_official_dictionaries(self, route: str) -> bool:
        """Internal-only dictionary routes; the gateway owns users and names."""
        prefix = "/v1/official-dictionaries"
        if route != prefix and not route.startswith(prefix + "/"):
            return False
        tail = route[len(prefix):].strip("/")
        parts = tail.split("/") if tail else []

        def body_object() -> dict:
            length = int(self.headers.get("Content-Length") or 0)
            if length <= 0 or length > MAX_BODY:
                raise ValueError("request body is required")
            body = self.body_bytes(MAX_BODY)
            if body is None:
                raise ValueError("request body is too large")
            payload = json.loads(body)
            if not isinstance(payload, dict):
                raise ValueError("request body must be a JSON object")
            return payload

        def checked(dictionary_id: str) -> str:
            if not DICTIONARY_ID_RE.fullmatch(dictionary_id):
                raise ValueError("invalid dictionary id")
            return dictionary_id

        try:
            if self.command == "POST" and not parts:
                payload = body_object()
                self.send_json(
                    200,
                    self.app.official_dictionary_create(
                        checked(str(payload.get("dictionary_id") or "").strip()),
                        str(payload.get("name") or ""),
                        payload.get("rules"),
                    ),
                )
            elif self.command == "POST" and len(parts) == 2 and parts[1] == "rules":
                payload = body_object()
                name = payload.get("name")
                self.send_json(
                    200,
                    self.app.official_dictionary_update(
                        checked(parts[0]),
                        None if name is None else str(name),
                        payload.get("rules"),
                    ),
                )
            elif self.command == "POST" and len(parts) == 2 and parts[1] == "archive":
                self.send_json(200, self.app.official_dictionary_archive(checked(parts[0])))
            else:
                self.send_error_json(404, "not found")
        except OfficialDictionaryUnknown as exc:
            self.send_error_json(404, f"没有这个发音词典（{exc}），请刷新页面后再试")
        except ValueError as exc:
            self.send_error_json(400, str(exc))
        except OfficialAPIError as exc:
            LOG.warning(
                "official dictionary %s failed: status=%s detail=%s",
                route,
                exc.status or "transport",
                exc.detail[:200],
            )
            # Upstream wording stays in the log: it is English and says nothing
            # a user can act on beyond trying again.
            self.send_error_json(
                400 if exc.status in (400, 422) else 502,
                f"上游拒绝了这次发音词典操作（HTTP {exc.status or 'timeout'}），请稍后重试",
            )
        except (RuntimeError, UnicodeDecodeError):
            self.send_error_json(502, "发音词典服务暂时不可用，请稍后重试")
        return True

    def handle_official_library(self, route: str) -> bool:
        """Internal routes for the curated community-voice pool."""
        prefix = "/v1/official-library"
        if route != prefix and not route.startswith(prefix + "/"):
            return False
        tail = route[len(prefix):].strip("/")
        parts = tail.split("/") if tail else []
        query = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)

        def one(name: str, default: str = "") -> str:
            return ((query.get(name) or [default])[0]).strip()

        def body_object() -> dict:
            length = int(self.headers.get("Content-Length") or 0)
            if length <= 0 or length > MAX_BODY:
                raise ValueError("request body is required")
            body = self.body_bytes(MAX_BODY)
            if body is None:
                raise ValueError("request body is too large")
            payload = json.loads(body)
            if not isinstance(payload, dict):
                raise ValueError("request body must be a JSON object")
            return payload

        try:
            if self.command in ("GET", "HEAD") and parts == ["quota"]:
                self.send_json(200, self.app.official_library_quota())
            elif self.command in ("GET", "HEAD") and parts == ["search"]:
                try:
                    page = int(one("page", "0") or 0)
                except ValueError:
                    page = 0
                self.send_json(
                    200,
                    self.app.official_library_search(
                        one("query"), page, one("language"), one("gender")
                    ),
                )
            elif self.command == "POST" and parts == ["add"]:
                payload = body_object()
                owner = str(payload.get("public_owner_id") or "").strip()
                shared_voice_id = str(payload.get("shared_voice_id") or "").strip()
                name = str(payload.get("name") or "").strip()
                if not VOICE_ID_RE.fullmatch(owner) or not VOICE_ID_RE.fullmatch(shared_voice_id):
                    raise ValueError("invalid shared voice id")
                if not 1 <= len(name) <= 100:
                    raise ValueError("name must be 1-100 characters")
                result = self.app.official_voice_from_library(owner, shared_voice_id, name)
                self.app.invalidate_official_voices(result["voice_id"])
                self.send_json(200, result)
            elif self.command == "POST" and parts == ["remove"]:
                payload = body_object()
                result = self.app.official_voice_delete(str(payload.get("voice_id") or ""))
                self.app.invalidate_official_voices(result["voice_id"])
                self.send_json(200, result)
            else:
                self.send_error_json(404, "not found")
        except OfficialAPIError as exc:
            LOG.warning(
                "official library %s failed: status=%s detail=%s",
                route,
                exc.status or "transport",
                exc.detail[:200],
            )
            if exc.status == 404:
                client_status = 404
            elif exc.status == 409:
                client_status = 409
            elif exc.status in (400, 422):
                client_status = 400
            else:
                client_status = 502
            self.send_error_json(
                client_status,
                exc.detail or "共享音色池暂时不可用，请稍后重试",
            )
        except ValueError as exc:
            self.send_error_json(400, str(exc))
        except (RuntimeError, UnicodeDecodeError):
            self.send_error_json(502, "共享音色池暂时不可用，请稍后重试")
        return True

    def handle_official_account(self, route: str) -> bool:
        """Internal-only read of the pooled accounts' character credits.

        Separate from /healthz: health answers "does the official side
        answer", this answers "how much is left, per key". Read-only: nothing
        here generates audio or spends credits.
        """
        prefix = "/v1/official-account"
        if route != prefix:
            return False
        if self.command in ("GET", "HEAD"):
            self.send_json(200, self.app.official_credit_report())
        else:
            self.send_error_json(404, "not found")
        return True

    def handle_official_accounts(self, route: str) -> bool:
        """Admin routes for the account registry: list, add a key, edit, sweep.

        Internal only, like the rest of the adapter. The add route carries a
        provider key, so neither the body nor the key is ever logged.
        """
        prefix = "/v1/official-accounts"
        if route != prefix and not route.startswith(prefix + "/"):
            return False
        tail = route[len(prefix):].strip("/")
        if self.command in ("GET", "HEAD") and not tail:
            self.send_json(200, self.app.official_account_report())
            return True
        if self.command != "POST" or not tail or "/" in tail:
            self.send_error_json(404, "not found")
            return True
        try:
            if tail == "sweep":
                self.send_json(200, self.app.official_account_sweep())
                return True
            body = self.body_bytes(MAX_BODY)
            if body is None:
                raise ValueError("request body is required")
            payload = json.loads(body)
            if not isinstance(payload, dict):
                raise ValueError("request body must be a JSON object")
            if tail == "add":
                self.send_json(200, self.app.official_account_add(payload))
            elif tail == "claim":
                self.send_json(200, self.app.official_account_claim(payload))
            elif tail == "release":
                self.send_json(200, self.app.official_account_release(payload))
            elif tail == "invite":
                self.send_json(200, self.app.official_account_invite(payload))
            elif tail == "revoke-invite":
                self.send_json(200, self.app.official_account_revoke_invite(payload))
            else:
                self.send_json(200, self.app.official_account_update(tail, payload))
        except (ValueError, UnicodeDecodeError) as exc:
            self.send_error_json(400, str(exc))
        except OfficialAPIError as exc:
            if tail in ("invite", "revoke-invite") and exc.status in (0, 403, 429, 503):
                self.send_error_json(503 if exc.status in (0, 503) else exc.status, "The voice service could not send the invitation")
                return True
            LOG.warning(
                "official accounts %s failed: status=%s",
                "update" if tail not in ("add", "sweep", "claim", "release", "invite", "revoke-invite") else tail,
                exc.status or "transport",
            )
            self.send_error_json(exc.status if exc.status in (400, 404, 409) else exc.client_status, exc.detail or str(exc))
        return True

    def handle_voice_package_speech(self, route: str) -> bool:
        """Internal Go-to-adapter call for a metered workbench package."""
        if route != "/v1/internal/voice-package/speech":
            return False
        expected = getattr(self.app.cfg, "voice_package_internal_token", "")
        supplied = self.headers.get("X-Voice-Package-Internal-Token") or ""
        if not expected or not hmac.compare_digest(expected, supplied):
            self.send_error_json(503, "voice package speech is not configured")
            return True
        if self.command != "POST":
            self.send_error_json(404, "not found")
            return True
        try:
            length = int(self.headers.get("Content-Length") or 0)
            if length <= 0 or length > MAX_BODY:
                raise ValueError("invalid request body")
            payload = json.loads(self.rfile.read(length))
            if not isinstance(payload, dict):
                raise ValueError("JSON object required")
            team = str(payload.get("team") or "")
            key_id = str(payload.get("key_id") or "")
            member_id = payload.get("member_id")
            if not isinstance(member_id, int) or member_id <= 0:
                raise ValueError("invalid member")
            if not isinstance(payload.get("request_id"), str) or not payload["request_id"]:
                raise ValueError("invalid request id")
            alias = str(payload.get("model") or "")
            model = MODEL_ALIASES.get(alias.lower().strip())
            if not model:
                raise ValueError("unknown model")
            voice = str(payload.get("voice") or "")
            if not VOICE_ID_RE.fullmatch(voice):
                raise ValueError("invalid voice")
            text = str(payload.get("text") or "")
            if not text.strip() or len(text) > MODEL_LIMITS.get(model, 10000):
                raise ValueError("invalid text")
            settings = payload.get("voice_settings")
            if settings is not None and not isinstance(settings, dict):
                raise ValueError("voice_settings must be an object")
            settings = normalize_voice_settings(settings, "elevenlabs")
            language = normalize_language(str(payload.get("language_code") or ""))
            key = self.app.official_package_key(key_id, team)
            audio = self.app.client.official_speech(
                model, voice, text, settings, language, key=key, key_only=True
            )
        except (ValueError, UnicodeDecodeError) as exc:
            self.send_error_json(400, str(exc), "speech_input_invalid")
            return True
        except OfficialVoiceAccountResting:
            self.send_error_json(503, "The package account is temporarily unavailable")
            return True
        except OfficialAPIError as exc:
            if exc.submit_unknown:
                self.send_header("X-TTS-Submit-Unknown", "1")
            self.send_error_json(
                exc.client_status, exc.detail or str(exc), "speech_upstream_failed"
            )
            return True
        self.send_bytes(200, "audio/mpeg", audio, extra_headers={"X-Character-Count": str(len(text))})
        return True

    def handle_official_mirror(self, route: str) -> bool:
        """Admin routes for copying a one-account voice onto the other account.

        A copy spends one voice slot and is invisible to callers: they keep
        using the site id, and the adapter substitutes the id the chosen
        account knows. Reading is free; creating spends a slot, never credits.
        """
        prefix = "/v1/official-voices/mirrors"
        if route != prefix and not route.startswith(prefix + "/"):
            return False
        tail = route[len(prefix):].strip("/")
        if self.command in ("GET", "HEAD") and not tail:
            self.send_json(200, self.app.official_mirror_report())
            return True
        if tail == "remove":
            allowed = self.command in ("POST", "DELETE")
        elif tail == "":
            allowed = self.command == "POST"
        else:
            allowed = False
        if not allowed:
            self.send_error_json(404, "not found")
            return True
        try:
            body = self.body_bytes(MAX_BODY)
            if body is None:
                raise ValueError("request body is required")
            payload = json.loads(body)
            if not isinstance(payload, dict):
                raise ValueError("request body must be a JSON object")
            voice_id = str(payload.get("voice_id") or "").strip()
            if not VOICE_ID_RE.fullmatch(voice_id):
                raise ValueError("invalid voice id")
            if tail == "remove":
                self.send_json(200, self.app.official_mirror_remove(voice_id))
            else:
                self.send_json(200, self.app.official_mirror_create(voice_id))
        except (ValueError, UnicodeDecodeError) as exc:
            self.send_error_json(400, str(exc))
        except OfficialCloneError as exc:
            # Same shape as the clone-create route: the human message and the
            # machine code the gateway knows (edits_exhausted / slots_full)
            # travel together, so a caller can still branch on the code.
            self.send_error_code(exc.status, exc.code, str(exc))
        except OfficialAPIError as exc:
            LOG.warning(
                "official mirror %s failed: status=%s detail=%s",
                tail or "create",
                exc.status or "transport",
                exc.detail[:200],
            )
            self.send_error_json(exc.client_status, str(exc))
        return True

    def send_bytes(self, status: int, content_type: str, data: bytes, filename: str | None = None, extra_headers: dict | None = None) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type or "application/octet-stream")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "private, max-age=300")
        self.send_header("X-Content-Type-Options", "nosniff")
        if filename:
            self.send_header("Content-Disposition", 'attachment; filename="' + filename + '"')
        for name, value in (extra_headers or {}).items():
            self.send_header(name, str(value))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def upstream_call(self, ok_status: int, call) -> None:
        """Run a proxy call and relay its JSON, wrapping transport errors."""
        try:
            status, payload = call()
        except (RuntimeError, ValueError, urllib.error.URLError) as exc:
            self.send_error_json(502, str(exc))
            return
        self.send_upstream(status if status else ok_status, payload)

    @staticmethod
    def task_route(route: str) -> tuple[str, str, str] | None:
        """Return (kind, task id, action) for an upstream task path."""
        for prefix, kind in (
            ("/v1/aidubbing/history", "dubbing"),
            ("/v1/voice-changer/history", "changer"),
            ("/v1/speech-to-text", "stt"),
            ("/v1/history", "tts"),
        ):
            if route == prefix:
                return kind, "", "list"
            if not route.startswith(prefix + "/"):
                continue
            parts = route[len(prefix) + 1 :].split("/")
            if len(parts) == 1 and parts[0]:
                return kind, parts[0], "detail"
            if len(parts) == 2 and parts[0] and parts[1] in ("audio", "srt", "retry"):
                return kind, parts[0], parts[1]
        return None

    @staticmethod
    def valid_task_id(task_id: str) -> bool:
        return bool(re.fullmatch(r"[A-Za-z0-9_-]{8,64}", task_id or ""))

    def handle_task_get(self, task: tuple[str, str, str]) -> None:
        kind, task_id, action = task
        if action == "list":
            query = urllib.parse.urlsplit(self.path).query
            path = TASK_ROUTES[kind]["list"]
            if query:
                path += "?" + query
            self.upstream_call(200, lambda: self.app.proxy_json("GET", path))
            return
        if not self.valid_task_id(task_id):
            self.send_error_json(400, "invalid task id")
            return
        try:
            if action == "detail":
                path = TASK_ROUTES[kind]["detail"].format(id=task_id)
                self.upstream_call(200, lambda: self.app.proxy_json("GET", path))
                return
            if action in ("audio", "srt"):
                content_type, data = self.app.task_file(kind, task_id, action)
                self.send_bytes(200, content_type, data)
                return
        except LookupError as exc:
            self.send_error_json(409, str(exc))
            return
        except (RuntimeError, urllib.error.URLError, ValueError) as exc:
            self.send_error_json(502, str(exc))
            return
        self.send_error_json(404, "not found")

    def send_upstream(self, status: int, payload: bytes) -> None:
        """Relay an upstream JSON response, wrapping non-JSON errors."""
        try:
            json.loads(payload or b"{}")
        except (ValueError, UnicodeDecodeError):
            self.send_error_json(502, trim(payload) or f"upstream status {status}")
            return
        body = payload or b"{}"
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def body_bytes(self, limit: int) -> bytes | None:
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            return None
        if length <= 0 or length > limit:
            return None
        return self.rfile.read(length)

    def send_audio_media(self, audio: bytes) -> None:
        self.send_response(200)
        self.send_header("Content-Type", "audio/mpeg")
        self.send_header("Content-Length", str(len(audio)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(audio)

    def handle_official_media(self, route: str) -> None:
        limit = MAX_VOICE_DESIGN_BODY if route.startswith("/v1/text-to-voice") else MAX_BODY
        body = self.body_bytes(limit)
        if body is None:
            self.send_error_json(400, "invalid request body")
            return
        try:
            request = json.loads(body)
        except (ValueError, UnicodeDecodeError):
            self.send_error_json(400, "invalid JSON body")
            return
        if not isinstance(request, dict):
            self.send_error_json(400, "request body must be a JSON object")
            return
        started = time.time()
        try:
            if route == "/v1/sound-generation":
                audio = self.app.sound_generation(
                    request.get("text"),
                    request.get("duration_seconds"),
                    request.get("prompt_influence"),
                    bool(request.get("loop")),
                    str(request.get("model_id") or ""),
                )
                self.send_audio_media(audio)
                detail = f"bytes={len(audio)}"
                kind = "sound-generation"
            elif route == "/v1/music":
                audio = self.app.music(
                    request.get("prompt"),
                    request.get("music_length_ms"),
                    str(request.get("model_id") or ""),
                    bool(request.get("force_instrumental")),
                )
                self.send_audio_media(audio)
                detail = f"bytes={len(audio)}"
                kind = "music"
            elif route == "/v1/text-to-voice/design":
                payload = self.app.voice_design_previews(
                    request.get("voice_description"),
                    str(request.get("text") or request.get("reference_text") or ""),
                    request.get("guidance_scale"),
                    request.get("should_enhance"),
                    request.get("language"),
                    request.get("n"),
                    request.get("speed"),
                    request.get("num_step"),
                    request.get("instruct_guidance_scale"),
                    request.get("seed"),
                )
                self.send_json(200, payload)
                detail = f"previews={len(payload['previews'])}"
                kind = "voice-design-previews"
            elif route == "/v1/text-to-voice/remix":
                payload = self.app.voice_remix_previews(
                    request.get("voice_id"),
                    request.get("voice_description"),
                    str(request.get("text") or ""),
                    request.get("guidance_scale"),
                )
                self.send_json(200, payload)
                detail = f"previews={len(payload['previews'])}"
                kind = "voice-remix-previews"
            elif route == "/v1/realtime-stt-token":
                payload = self.app.official_realtime_token(
                    request.get("max_session_duration_seconds")
                )
                self.send_json(200, payload)
                detail = "token-minted"
                kind = "realtime-stt-token"
            else:
                payload = self.app.voice_design_create(
                    request.get("voice_name"),
                    request.get("voice_description"),
                    request.get("generated_voice_id"),
                    str(request.get("audio_base64") or ""),
                    str(request.get("reference_text") or ""),
                    str(request.get("language") or ""),
                    str(request.get("design_signature") or ""),
                    str(request.get("design_account_id") or ""),
                )
                self.send_json(200, payload)
                detail = "voice-created"
                kind = "voice-design-create"
        except SpeechInputError as exc:
            self.send_error_json(400, str(exc))
            return
        except OfficialQuotaError as exc:
            LOG.warning("official credits unavailable for %s: %s", route, exc)
            self.send_error_json(429, str(exc))
            return
        except OfficialAPIError as exc:
            LOG.warning(
                "official %s failed status=%s", route, exc.status or "transport"
            )
            self.send_error_json(exc.client_status, str(exc))
            return
        except (RuntimeError, ValueError, urllib.error.URLError) as exc:
            LOG.warning("%s failed err=%s", route, exc)
            self.send_error_json(502, str(exc))
            return
        LOG.info(
            "%s ok %s ms=%d", kind, detail, int((time.time() - started) * 1000)
        )

    def handle_official_upload(self, route: str) -> None:
        content_type = self.headers.get("Content-Type") or ""
        if not content_type.lower().startswith("multipart/form-data"):
            self.send_error_json(400, "multipart/form-data required")
            return
        body = self.body_bytes(MAX_UPLOAD)
        if body is None:
            self.send_error_json(
                413, f"upload must be smaller than {MAX_UPLOAD // (1 << 20)}MB"
            )
            return
        started = time.time()
        try:
            payload, mime = self.app.official_upload(route, body, content_type)
        except OfficialQuotaError as exc:
            LOG.warning("official credits unavailable for %s: %s", route, exc)
            self.send_error_json(429, str(exc))
            return
        except OfficialAPIError as exc:
            LOG.warning(
                "official %s failed status=%s", route, exc.status or "transport"
            )
            self.send_error_json(exc.client_status, str(exc))
            return
        except (RuntimeError, ValueError) as exc:
            LOG.warning("%s failed err=%s", route, exc)
            self.send_error_json(502, str(exc))
            return
        if mime.startswith("audio/"):
            self.send_audio_media(payload)
            detail = f"bytes={len(payload)}"
        else:
            try:
                self.send_json(200, json.loads(payload))
            except (ValueError, UnicodeDecodeError):
                self.send_error_json(502, "upstream returned an unreadable body")
                return
            detail = f"bytes={len(payload)}"
        LOG.info(
            "%s ok %s ms=%d",
            route.strip("/"),
            detail,
            int((time.time() - started) * 1000),
        )

    def handle_clone(self) -> None:
        content_type = self.headers.get("Content-Type") or ""
        if not content_type.startswith("multipart/form-data"):
            self.send_error_json(400, "multipart/form-data required")
            return
        body = self.body_bytes(MAX_VOICE_UPLOAD)
        if body is None:
            self.send_error_json(413, f"voice sample must be smaller than {MAX_VOICE_UPLOAD // (1 << 20)}MB")
            return
        try:
            status, payload = self.app.proxy_voice(
                "POST", "clone", body, content_type
            )
        except RuntimeError as exc:
            self.send_error_json(502, str(exc))
            return
        if 200 <= status < 300:
            self.app.invalidate_voices()
        LOG.info("voice clone request -> upstream status=%d", status)
        self.send_upstream(status, payload)

    def library_params(self) -> tuple[str, str, int, int, str, str]:
        query = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)

        def one(name: str, default: str = "") -> str:
            values = query.get(name)
            return (values[0] if values else default).strip()

        source = one("source", "default").lower()
        if source not in LIBRARY_SOURCES:
            raise ValueError("unknown voice library")
        try:
            page = int(one("page", "0"))
            page_size = int(one("page_size", "30"))
        except ValueError:
            raise ValueError("page and page_size must be integers")
        return (
            source,
            one("search")[:100],
            min(1000, max(0, page)),
            min(100, max(1, page_size)),
            one("gender")[:20],
            one("language")[:20],
        )

    def caller_group(self) -> str:
        """Resolve the caller token's site group so the voice list matches it.

        The list endpoints are public, but clients such as Operit send their API
        key. A token in the official group must only see official voices; the
        third-party group must not see them. Unknown or missing tokens keep the
        full catalog, which is also what the studio and channel-key calls use.
        """
        auth = self.headers.get("Authorization") or ""
        if not auth.lower().startswith("bearer "):
            return ""
        key = auth[7:].strip()
        if key.startswith("sk-"):
            key = key[3:]
        if not key:
            return ""
        now = time.time()
        with _token_group_lock:
            cached = _token_group_cache.get(key)
            if cached and cached[0] > now:
                return cached[1]
        group = ""
        try:
            uri = "file:" + NEWAPI_DB_PATH + "?mode=ro"
            with contextlib.closing(sqlite3.connect(uri, uri=True, timeout=1.0)) as db:
                row = db.execute(
                    'SELECT t."group", u."group" FROM tokens t '
                    "LEFT JOIN users u ON u.id = t.user_id "
                    "WHERE t.key = ? AND t.status = 1 LIMIT 1",
                    (key,),
                ).fetchone()
            if row:
                group = (row[0] or row[1] or "").strip()
        except Exception:
            LOG.debug("token group lookup failed", exc_info=True)
        with _token_group_lock:
            _token_group_cache[key] = (now + TOKEN_GROUP_TTL, group)
        return group

    def do_GET(self) -> None:  # noqa: N802
        route = self.path.split("?")[0].rstrip("/")
        if self.handle_owned_dubbing(route):
            return
        if self.handle_official_clone(route):
            return
        if self.handle_official_library(route):
            return
        if self.handle_official_account(route):
            return
        if self.handle_official_accounts(route):
            return
        if self.handle_official_mirror(route):
            return
        stt_prefix = "/v1/voice-jobs/stt/"
        if route.startswith(stt_prefix):
            parts = route[len(stt_prefix):].split("/")
            formats = {
                "txt": "text/plain; charset=utf-8", "srt": "application/x-subrip; charset=utf-8",
                "html": "text/html; charset=utf-8",
                "segmented_json": "application/json; charset=utf-8", "json": "application/json; charset=utf-8",
            }
            if len(parts) != 3 or parts[1] != "additional" or parts[2] not in formats or not self.valid_task_id(parts[0]):
                self.send_error_json(404, "Transcription attachment not found")
                return
            try:
                task = self.app.task_detail("stt", parts[0])
                if task.get("status") != "completed":
                    raise LookupError("Transcription is not ready")
                result = task.get("result") or {}
                extension = parts[2]
                content = None
                encoded = False
                if extension == "txt" and isinstance(result.get("text"), str):
                    content = result["text"]
                elif extension == "json":
                    content = json.dumps(result, ensure_ascii=False)
                else:
                    for item in result.get("additional_formats") or []:
                        if isinstance(item, dict) and (str(item.get("file_extension", "")).lstrip(".").lower() == extension or item.get("requested_format") == extension) and isinstance(item.get("content"), str):
                            content = item["content"]
                            encoded = item.get("is_base64_encoded") is True or item.get("encoding") == "base64"
                            break
                if content is None:
                    self.send_error_json(404, "Transcription attachment is unavailable")
                    return
                if encoded:
                    data = base64.b64decode(content, validate=True)
                else:
                    data = content.encode()
                suffix = "json" if extension == "segmented_json" else extension
                self.send_bytes(200, formats[extension], data, "transcript." + suffix)
            except LookupError as exc:
                self.send_error_json(409, str(exc))
            except (RuntimeError, OSError, ValueError, urllib.error.URLError):
                self.send_error_json(502, "Unable to read transcription attachment")
            return
        if route in ("/v1/voices", "/v1/audio/voices"):
            payload = self.app.catalog()
            # Some OpenAI-compatible clients (Operit) parse only an `id` field.
            # Keep voice_id for our own frontend and add id as an alias.
            for item in payload.get("voices", []):
                if isinstance(item, dict) and isinstance(item.get("voice_id"), str):
                    item.setdefault("id", item["voice_id"])
            group = self.caller_group()
            # Say which group the list was cut for. The 8091 facade proxies
            # this payload and has to know whether "my-clone" belongs in it.
            payload["group"] = group
            if group in ("语音-官方", "语音-第三方"):
                want_official = group == "语音-官方"
                payload["voices"] = [
                    item
                    for item in payload.get("voices", [])
                    if bool(item.get("official")) == want_official
                ]
                ids = {item.get("voice_id") for item in payload["voices"]}
                if payload.get("default_voice_id") not in ids:
                    payload.pop("default_voice_id", None)
            self.send_json(200, payload)
            return
        if route == "/v1/voices/processing":
            try:
                status, payload = self.app.proxy_voice("GET", "processing")
            except RuntimeError as exc:
                self.send_error_json(502, str(exc))
                return
            self.send_upstream(status, payload)
            return
        if route == "/v1/voices/library":
            try:
                payload = self.app.library(
                    *self.library_params()
                )
            except ValueError as exc:
                self.send_error_json(400, str(exc))
                return
            except (RuntimeError, json.JSONDecodeError) as exc:
                LOG.warning("voice library unavailable: %s", exc)
                self.send_error_json(502, str(exc))
                return
            self.send_json(200, payload)
            return
        if route == "/v1/languages":
            query = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
            provider = (query.get("provider") or [""])[0].strip().lower()
            if provider not in ("", "elevenlabs", "minimax", "capcut"):
                self.send_error_json(400, "unknown provider")
                return
            self.upstream_call(200, lambda: self.app.languages(provider))
            return
        if route == "/v1/models":
            params = urllib.parse.parse_qs(
                urllib.parse.urlsplit(self.path).query, keep_blank_values=True
            )
            providers = params.get("provider", [])
            if len(providers) > 1:
                self.send_error_json(400, "provider must be specified at most once")
                return
            provider = (providers[0] if providers else "").strip()
            try:
                self.upstream_call(200, lambda: self.app.models(provider or None))
            except ValueError as exc:
                self.send_error_json(400, str(exc))
            return
        if route == "/v1/audio-effects/catalog":
            # official_audio_effects_catalog never raises: a failed upstream
            # read answers with the last good document (empty at first), so a
            # stalled account degrades the dropdowns instead of the page.
            self.send_json(200, self.app.official_audio_effects_catalog())
            return
        if route == "/v1/voices/preview":
            query = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)

            def one(name: str) -> str:
                return ((query.get(name) or [""])[0]).strip()

            source = one("source").lower()
            voice_id = one("voice_id")
            valid = source == "capcut" and self.valid_task_id(voice_id)
            if source == "fish":
                valid = len(voice_id) <= 64 and bool(
                    re.fullmatch(r"[0-9a-fA-F]{32}", voice_id)
                    or VOICE_ID_RE.fullmatch(voice_id)
                )
            if not valid:
                self.send_error_json(400, "invalid preview request")
                return
            try:
                if source == "fish":
                    content_type, data = self.app.fish_preview(
                        voice_id, one("model")[:100], one("language")[:100]
                    )
                else:
                    content_type, data = self.app.capcut_preview(voice_id)
            except FishAPIError as exc:
                self.send_error_json(exc.client_status, str(exc))
                return
            except (RuntimeError, urllib.error.URLError) as exc:
                self.send_error_json(502, str(exc))
                return
            self.send_bytes(200, content_type, data)
            return
        task = self.task_route(route)
        if task:
            self.handle_task_get(task)
            return
        if self.path.startswith("/healthz"):
            payload = {
                "ok": True,
                "upstream": self.app.cfg.primary.base_url,
                "fallback": self.app.cfg.fallback.configured,
                "new_voice_jobs_upstream": self.app.new_supplier().base_url,
            }
            if "deep=vibi" in self.path:
                ok, detail = self.app.health()
                payload["probe"] = "vibi"
                payload["upstream_ok"] = ok
                payload["upstream_detail"] = detail
                self.send_json(200 if ok else 503, payload)
                return
            if "deep=1" in self.path or "deep=true" in self.path:
                # Deep means the account path paid traffic uses, not the
                # third-party fallback that most requests never touch.
                ok, detail = self.app.official_health_cached()
                payload["probe"] = "official"
                payload["upstream_ok"] = ok
                payload["upstream_detail"] = detail
                self.send_json(200 if ok else 503, payload)
                return
            self.send_json(200, payload)
            return
        self.send_error_json(404, "not found")

    def do_DELETE(self) -> None:  # noqa: N802
        route = self.path.split("?")[0].rstrip("/")
        if self.handle_owned_dubbing(route):
            return
        if self.handle_official_clone(route):
            return
        if self.handle_official_mirror(route):
            return
        task = self.task_route(route)
        if task and task[2] == "detail":
            kind, task_id, _ = task
            if not self.valid_task_id(task_id):
                self.send_error_json(400, "invalid task id")
                return
            delete = TASK_ROUTES[kind]["delete"]
            if not delete:
                self.send_error_json(400, "tasks of this kind cannot be deleted")
                return
            path = delete.format(id=task_id)
            self.upstream_call(200, lambda: self.app.proxy_json("DELETE", path))
            return
        prefix = "/v1/voices/"
        if not route.startswith(prefix):
            self.send_error_json(404, "not found")
            return
        voice_id = route[len(prefix):].strip("/")
        if not voice_id or "/" in voice_id:
            self.send_error_json(400, "invalid voice id")
            return
        try:
            status, payload = self.app.proxy_voice("DELETE", voice_id)
        except RuntimeError as exc:
            self.send_error_json(502, str(exc))
            return
        if 200 <= status < 300:
            self.app.invalidate_voices()
        self.send_upstream(status, payload)

    def do_HEAD(self) -> None:  # noqa: N802
        self.do_GET()

    def paused_feature_label(self, route: str) -> str:
        for name in self.app.cfg.paused_features:
            prefix, label = OFFICIAL_PAUSABLE_FEATURES[name]
            if route == prefix or route.startswith(prefix + "/"):
                return label
        return ""

    def do_POST(self) -> None:  # noqa: N802
        route = self.path.split("?")[0].rstrip("/")
        paused = self.paused_feature_label(route)
        if paused:
            self.send_error_json(
                503, f"{paused}功能暂时下架了，本次没有扣费", "feature_paused"
            )
            return
        if self.handle_owned_dubbing(route):
            return
        if self.handle_official_clone(route):
            return
        if self.handle_official_dictionaries(route):
            return
        if self.handle_official_library(route):
            return
        if self.handle_official_mirror(route):
            return
        if self.handle_official_accounts(route):
            return
        if self.handle_voice_package_speech(route):
            return
        if route == "/v1/voice-jobs/tts":
            body = self.body_bytes(MAX_BODY)
            if body is None:
                self.send_error_json(400, "Invalid asynchronous speech body")
                return
            try:
                payload = json.loads(body)
                if not isinstance(payload, dict):
                    raise ValueError("JSON object required")
                voice = payload.pop("voice_id", "")
                if not isinstance(voice, str) or not VOICE_ID_RE.fullmatch(voice):
                    raise ValueError("A valid voice_id is required")
                if not isinstance(payload.get("text"), str) or not payload["text"].strip():
                    raise ValueError("text is required")
                path = "/v1/text-to-speech/" + urllib.parse.quote(voice, safe="")
            except (ValueError, UnicodeDecodeError) as exc:
                self.send_error_json(400, str(exc))
                return
            self.upstream_call(202, lambda: self.app.proxy_json("POST", path, payload))
            return
        task = self.task_route(route)
        if task and task[2] == "retry":
            kind, task_id, _ = task
            if not self.valid_task_id(task_id):
                self.send_error_json(400, "invalid task id")
                return
            retry = TASK_ROUTES[kind]["retry"]
            if not retry:
                self.send_error_json(400, "tasks of this kind cannot be retried")
                return
            path = retry.format(id=task_id)
            self.upstream_call(202, lambda: self.app.proxy_json("POST", path))
            return
        if route.startswith("/v1/"):
            spec = PROXY_ROUTES.get(route[len("/v1/"):])
        else:
            spec = None
        if spec:
            upstream, body_kind = spec
            if body_kind == "json":
                length = int(self.headers.get("Content-Length") or 0)
                body = None
                if length > 0:
                    if length > MAX_BODY:
                        self.send_error_json(413, "request body is too large")
                        return
                    try:
                        body = json.loads(self.rfile.read(length))
                    except (ValueError, UnicodeDecodeError):
                        self.send_error_json(400, "invalid JSON body")
                        return
                self.upstream_call(
                    200, lambda: self.app.proxy_json("POST", upstream, body)
                )
                return
            content_type = self.headers.get("Content-Type") or ""
            if not content_type.startswith("multipart/form-data"):
                self.send_error_json(400, "multipart/form-data required")
                return
            body = self.body_bytes(MAX_UPLOAD)
            if body is None:
                self.send_error_json(
                    413,
                    f"upload must be smaller than {MAX_UPLOAD // (1 << 20)}MB",
                )
                return
            self.upstream_call(
                202,
                lambda: self.app.proxy_raw("POST", upstream, body, content_type),
            )
            return
        if route in OFFICIAL_MEDIA_ROUTES:
            self.handle_official_media(route)
            return
        if route in OFFICIAL_UPLOAD_ROUTES:
            self.handle_official_upload(route)
            return
        if route == "/v1/voices/clone":
            self.handle_clone()
            return
        if route == "/v1/audio/speech/with-timestamps":
            self.handle_speech_with_timestamps(urllib.parse.urlsplit(self.path).query)
            return
        if route == "/v1/internal/official-speech-ws-target":
            self.handle_official_ws_target()
            return
        prefix = "/v1/voices/"
        if route.startswith(prefix) and route.endswith("/retry"):
            voice_id = route[len(prefix): -len("/retry")].strip("/")
            if not voice_id or "/" in voice_id:
                self.send_error_json(400, "invalid voice id")
                return
            try:
                status, payload = self.app.proxy_voice("POST", f"{voice_id}/retry")
            except RuntimeError as exc:
                self.send_error_json(502, str(exc))
                return
            if 200 <= status < 300:
                self.app.invalidate_voices()
            self.send_upstream(status, payload)
            return
        if not route.startswith("/v1/audio/speech"):
            self.send_error_json(404, "not found")
            return
        route_mode = (self.headers.get("X-TTS-Route") or "auto").strip().lower()
        if route_mode not in ("auto", "vibi", "official"):
            self.send_error_json(400, "invalid X-TTS-Route", "speech_input_invalid")
            return
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > MAX_BODY:
            self.send_error_json(400, "invalid request body", "speech_input_invalid")
            return
        try:
            req = json.loads(self.rfile.read(length))
        except (ValueError, UnicodeDecodeError):
            self.send_error_json(400, "invalid JSON body", "speech_input_invalid")
            return

        alias = str(req.get("model") or "")
        model = MODEL_ALIASES.get(alias.lower().strip())
        if not model:
            self.send_error_json(400, f"unknown model {alias!r}", "speech_input_invalid")
            return
        text = str(req.get("input") or "")
        if not text.strip():
            self.send_error_json(400, "input is required", "speech_input_invalid")
            return
        if len(text) > MODEL_LIMITS.get(model, 10000):
            self.send_error_json(400, f"input exceeds {MODEL_LIMITS[model]} characters for {model}", "speech_input_invalid")
            return
        raw_voice = str(req.get("voice") or "")
        try:
            voice_token, embedded = split_voice_param(raw_voice)
            metadata = req.get("metadata")
            if metadata is not None and not isinstance(metadata, dict):
                raise ValueError("metadata must be an object")
            embedded_provider = str(embedded.get("provider") or "").strip().lower()
            metadata_provider = str((metadata or {}).get("provider") or "").strip().lower()
            if embedded_provider and metadata_provider and embedded_provider != metadata_provider:
                raise ValueError("conflicting provider hints")
            provider_hint = metadata_provider or embedded_provider
            if provider_hint not in ("", "elevenlabs", "minimax", "capcut"):
                raise ValueError("invalid provider")

            provider_for_settings = provider_hint
            if (
                not provider_for_settings
                and route_mode == "official"
                and self.app.cfg.fish_ready
                and not self.app.cfg.official_keys
            ):
                provider_for_settings = "fish"
            model_hint = str((metadata or {}).get("model") or "").strip()
            if not provider_for_settings and model_hint in MINIMAX_MODEL_IDS:
                provider_for_settings = "minimax"
            if not provider_for_settings and (
                CLONE_ID_RE.match(voice_token) or SYSTEM_VOICE_RE.match(voice_token)
            ):
                provider_for_settings = "minimax"

            settings = normalize_voice_settings(embedded.get("settings"), provider_for_settings)
            explicit = normalize_voice_settings(req.get("voice_settings"), provider_for_settings)
            settings.update(explicit)
            if req.get("speed") is not None:
                settings["speed"] = clamp_speed(req.get("speed"), provider_for_settings)
            language = normalize_language(
                str(
                    embedded.get("language")
                    or req.get("language_code")
                    or req.get("language")
                    or ""
                )
            )
            dictionary_ids = normalize_dictionary_ids(
                req.get("pronunciation_dictionary_ids")
            )
            effects = normalize_audio_effects(req.get("audio_effects"))
        except ValueError as exc:
            self.send_error_json(400, str(exc), "speech_input_invalid")
            return
        try:
            voice = self.app.resolve_voice(voice_token)
        except SpeechInputError as exc:
            self.send_error_json(400, str(exc), "speech_input_invalid")
            return

        started = time.time()
        try:
            if req.get("stream_format") == "chunked":
                # Only the official route streams; when it declines (third-
                # party provider or group) the buffered call below answers
                # with a plain Content-Length body the client reads the same
                # way.
                handled = self.stream_official_speech(
                    alias,
                    voice,
                    text,
                    settings,
                    language or None,
                    provider_hint or None,
                    route_mode,
                    dictionary_ids,
                    effects,
                    started,
                )
                if handled:
                    return
            audio, source = self.app.synthesize(alias, voice, text, settings, language or None, provider_hint or None, route_mode, dictionary_ids, effects)

        except Busy as exc:
            self.send_error_json(429, str(exc), "speech_upstream_failed")
            return
        except SpeechInputError as exc:
            self.send_error_json(400, str(exc), "speech_input_invalid")
            return
        except OfficialQuotaError as exc:
            LOG.warning("official monthly budget exhausted: %s", exc)
            self.send_error_json(429, str(exc), "speech_upstream_failed")
            return
        except OfficialVoiceAccountResting:
            # The voice is fine; the account that holds it is parked for a few
            # minutes. Retrying later works, so ask the user to wait instead of
            # telling them the voice is gone.
            LOG.info("official voice resting; voice=%s", voice[:64])
            self.send_error_json(
                429,
                "这个音色所在的官方通道正在短暂恢复（通常是额度或限流），一般 5 分钟内会自己好。"
                "音色没有丢：等几分钟用同一个音色再试就行，不用换音色，也不用重新克隆。"
                "超过 10 分钟还不行，请联系站长。",
                "speech_upstream_failed",
            )
            return
        except OfficialAPIError as exc:
            LOG.warning(
                "official speech failed model=%s status=%s",
                model,
                exc.status or "transport",
            )
            code = "speech_upstream_failed"
            message = str(exc)
            if exc.submit_unknown or (
                exc.generation_request and (exc.status == 0 or exc.status >= 500)
            ):
                code = SpeechResultUnknown.code
                message = str(SpeechResultUnknown())
            elif is_voice_access_denied_detail(exc.detail):
                # The account is fine; this one voice is flagged upstream.
                code = "speech_input_invalid"
                message = (
                    "这个音色被官方要求先完成语音验证，现在不能合成。"
                    "请换一个音色；如果这是你自己克隆的音色，"
                    "请到 elevenlabs.io 的声音页面完成验证后再试。"
                )
            elif exc.status in (401, 403):
                code = "upstream_auth_failed"
                message = "官方语音服务的上游账号认证失败，不是你的站内令牌有误，请联系站长处理。"
            elif exc.status in (400, 404) and is_voice_not_found_detail(exc.detail):
                code = "speech_input_invalid"
                message = "所选音色不存在或当前不可用，请刷新音色列表后重新选择，不要反复重试同一个音色。"
            self.send_error_json(exc.client_status, message, code)
            return
        except OfficialDictionaryUnknown as exc:
            self.send_error_json(
                404,
                f"发音词典已经不存在（{exc}），请刷新音色工坊后重新选择。",
                "speech_input_invalid",
            )
            return
        except OfficialDictionaryKeyMissing:
            self.send_error_json(
                503,
                "发音词典暂时不可用，请稍后再试；不需要重新新建词典。",
                "speech_upstream_failed",
            )
            return
        except FishVoiceUnavailable as exc:
            LOG.info("official voice is not available on Fish; voice=%s", voice[:64])
            self.send_error_json(400, str(exc), "speech_input_invalid")
            return
        except FishAPIError as exc:
            LOG.warning(
                "fish speech failed model=%s voice=%s status=%s",
                model,
                voice[:64],
                exc.status or "transport",
            )
            self.send_error_json(exc.client_status, str(exc), "speech_upstream_failed")
            return
        except TaskFailed as exc:
            # The voice id is what support needs to answer "voice not found":
            # the upstream message never says which voice it could not find.
            LOG.warning("task failed model=%s voice=%s err=%s", model, voice[:64], exc)
            if str(exc).strip().rstrip(".").casefold() == "the selected voice was not found":
                # Keep the upstream wording so clients matching on it still
                # work, and add what to do next: the id is not in this
                # account's catalog, so retrying it will fail forever.
                self.send_error_json(
                    400,
                    f"{str(exc).strip()} 该音色不在本站账号的可用列表里，"
                    "请先调用 GET /v1/voices 取一个可用音色 id，不要反复重试同一个 id。",
                    "speech_input_invalid",
                )
                return
            if not exc.retry_safe:
                self.send_error_json(502, str(SpeechResultUnknown()), exc.code)
            else:
                self.send_error_json(502, f"upstream generation failed: {exc}", "speech_upstream_failed")
            return
        except SpeechResultUnknown as exc:
            LOG.warning("speech result unknown model=%s", model)
            self.send_error_json(502, str(exc), exc.code)
            return
        except SubmitRejected as exc:
            LOG.warning("speech submit rejected model=%s status=%s", model, exc.status)
            status = 502 if exc.status in (401, 403, 429) else 400
            if exc.status in (401, 403):
                self.send_error_json(
                    status,
                    "第三方语音服务的上游账号认证失败，不是你的站内令牌有误，请联系站长处理。",
                    "upstream_auth_failed",
                )
            else:
                self.send_error_json(status, str(exc), "speech_upstream_failed")
            return
        except TimeoutError as exc:
            LOG.warning("task timed out model=%s err=%s", model, exc)
            self.send_error_json(504, f"upstream generation did not finish: {exc}", "speech_upstream_failed")
            return
        except (RuntimeError, ValueError, urllib.error.URLError) as exc:
            LOG.warning("speech failed model=%s err=%s", model, exc)
            self.send_error_json(502, str(exc), "speech_upstream_failed")
            return

        LOG.info(
            "speech ok model=%s chars=%d bytes=%d source=%s settings=%s dicts=%d ms=%d",
            model, len(text), len(audio), source,
            json.dumps(settings, sort_keys=True) if settings else "-",
            len(dictionary_ids),
            int((time.time() - started) * 1000),
        )
        self.send_response(200)
        self.send_header("Content-Type", "audio/mpeg")
        self.send_header("Content-Length", str(len(audio)))
        self.end_headers()
        self.wfile.write(audio)

    def handle_speech_with_timestamps(self, raw_query: str) -> None:
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > MAX_BODY:
            self.send_error_json(400, "invalid request body", "speech_input_invalid")
            return
        try:
            req = json.loads(self.rfile.read(length))
        except (ValueError, UnicodeDecodeError):
            self.send_error_json(400, "invalid JSON body", "speech_input_invalid")
            return
        alias = str(req.get("model") or "eleven-v3")
        model = MODEL_ALIASES.get(alias.lower().strip())
        if not model:
            self.send_error_json(400, f"unknown model {alias!r}", "speech_input_invalid")
            return
        text = str(req.get("input") or "")
        if not text.strip():
            self.send_error_json(400, "input is required", "speech_input_invalid")
            return
        if len(text) > MODEL_LIMITS.get(model, 5000):
            self.send_error_json(
                400,
                f"input exceeds {MODEL_LIMITS[model]} characters for {model}",
                "speech_input_invalid",
            )
            return
        query_params = urllib.parse.parse_qs(raw_query)
        output_format = (
            str(req.get("output_format") or "")
            or (query_params.get("output_format") or [""])[0]
            or OFFICIAL_ELEVENLABS_OUTPUT_FORMAT
        ).strip()
        try:
            voice_token, embedded = split_voice_param(str(req.get("voice") or ""))
            settings_provider = (
                "fish"
                if self.app.cfg.fish_ready and not self.app.cfg.official_keys
                else "elevenlabs"
            )
            settings = normalize_voice_settings(embedded.get("settings"), settings_provider)
            settings.update(normalize_voice_settings(req.get("voice_settings"), settings_provider))
            if req.get("speed") is not None:
                settings["speed"] = clamp_speed(req.get("speed"), settings_provider)
            language = normalize_language(
                str(
                    embedded.get("language")
                    or req.get("language_code")
                    or req.get("language")
                    or ""
                )
            )
            dictionary_ids = normalize_dictionary_ids(req.get("pronunciation_dictionary_ids"))
            effects = normalize_audio_effects(req.get("audio_effects"))
            voice = self.app.resolve_voice(voice_token)
            payload = self.app.synthesize_official_with_timestamps(
                alias,
                voice,
                text,
                output_format,
                settings,
                language or None,
                dictionary_ids,
                effects,
            )
        except Busy as exc:
            self.send_error_json(429, str(exc), "speech_upstream_failed")
            return
        except SpeechInputError as exc:
            self.send_error_json(400, str(exc), "speech_input_invalid")
            return
        except OfficialQuotaError as exc:
            self.send_error_json(429, str(exc), "speech_upstream_failed")
            return
        except OfficialVoiceAccountResting:
            self.send_error_json(
                429,
                "这个音色所在的官方通道正在短暂恢复，请等几分钟再试。",
                "speech_upstream_failed",
            )
            return
        except OfficialAPIError as exc:
            code = "speech_upstream_failed"
            message = str(exc)
            if is_voice_access_denied_detail(exc.detail):
                code = "speech_input_invalid"
                message = (
                    "这个音色被官方要求先完成语音验证，现在不能合成。"
                    "请换一个音色；如果这是你自己克隆的音色，"
                    "请到 elevenlabs.io 的声音页面完成验证后再试。"
                )
            elif exc.status in (401, 403):
                code = "upstream_auth_failed"
                message = "官方语音服务的上游账号认证失败，不是你的站内令牌有误，请联系站长处理。"
            elif exc.status in (400, 404) and is_voice_not_found_detail(exc.detail):
                code = "speech_input_invalid"
            self.send_error_json(exc.client_status, message, code)
            return
        except FishVoiceUnavailable as exc:
            # Same answer as buffered speech: the voice has no Fish route, so
            # retrying it cannot help and the caller must pick another one.
            LOG.info(
                "official voice is not available on Fish; voice=%s",
                str(req.get("voice") or "")[:64],
            )
            self.send_error_json(400, str(exc), "speech_input_invalid")
            return
        except FishAPIError as exc:
            LOG.warning(
                "fish timestamps failed status=%s", exc.status or "transport"
            )
            self.send_error_json(exc.client_status, str(exc), "speech_upstream_failed")
            return
        body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("X-Character-Count", str(len(text)))
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def handle_official_ws_target(self) -> None:
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > MAX_BODY:
            self.send_error_json(400, "invalid request body", "speech_input_invalid")
            return
        try:
            req = json.loads(self.rfile.read(length))
        except (ValueError, UnicodeDecodeError):
            self.send_error_json(400, "invalid JSON body", "speech_input_invalid")
            return
        try:
            voice_token, _ = split_voice_param(str(req.get("voice") or ""))
            voice = self.app.resolve_voice(voice_token)
            alias = str(req.get("model") or "eleven-flash-v2.5")
            dictionary_ids = normalize_dictionary_ids(req.get("pronunciation_dictionary_ids"))
            info = self.app.official_ws_target(alias, voice, dictionary_ids)
        except SpeechInputError as exc:
            self.send_error_json(400, str(exc), "speech_input_invalid")
            return
        except OfficialQuotaError as exc:
            self.send_error_json(429, str(exc), "speech_upstream_failed")
            return
        except OfficialAPIError as exc:
            self.send_error_json(exc.client_status, str(exc), "speech_upstream_failed")
            return
        body = json.dumps(info, separators=(",", ":")).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def stream_official_speech(
        self,
        alias: str,
        voice: str,
        text: str,
        settings: dict | None,
        language: str | None,
        provider_hint: str | None,
        route_mode: str,
        dictionary_ids: list[str] | None,
        effects: dict | None,
        started: float,
    ) -> bool:
        """Serve the official /stream variant as chunked audio.

        Returns True once the response has been written — a full stream, or an
        honest truncation after the headers went out. Returns False when this
        request is not for the official route, so the caller falls back to
        buffered synthesis. Mapped upstream errors (busy, quota, resting,
        refused keys) are raised before any byte reaches the client and are
        answered by handleSpeech's handlers.
        """
        stream = self.app.synthesize_official_stream(
            alias,
            voice,
            text,
            settings,
            language,
            provider_hint,
            route_mode,
            dictionary_ids,
            effects,
        )
        if stream is None:
            return False
        response, mime, finish = stream
        committed = False
        served = 0
        try:
            while True:
                chunk = response.read(8192)
                if not chunk:
                    break
                if not committed:
                    self.send_response(200)
                    self.send_header("Content-Type", mime)
                    self.send_header("Transfer-Encoding", "chunked")
                    self.send_header("Cache-Control", "no-store")
                    self.end_headers()
                    committed = True
                served += len(chunk)
                self.wfile.write(b"%x\r\n" % len(chunk) + chunk + b"\r\n")
                # A runaway upstream must not hold a slot forever; twice the
                # buffered cap is generous for any real speech run.
                if served > MAX_AUDIO * 2:
                    LOG.warning(
                        "official stream over the safety cap voice=%s served=%d",
                        voice[:64],
                        served,
                    )
                    break
            if not committed:
                # The upstream closed without a single byte, which the buffered
                # path also answers as a mapped upstream failure.
                raise OfficialAPIError(502)
            self.wfile.write(b"0\r\n\r\n")
        except OfficialAPIError:
            raise
        except (urllib.error.URLError, socket.timeout, TimeoutError, OSError) as exc:
            if not committed:
                # The upstream generated audio and then died before the first
                # byte: the result is unknown, so no automatic retry may double
                # the spend. The budget settles in finish() below.
                raise OfficialAPIError() from None
            LOG.warning(
                "official stream truncated voice=%s served=%d err=%s",
                voice[:64],
                served,
                exc,
            )
            try:
                self.wfile.write(b"0\r\n\r\n")
            except OSError:
                pass  # the listener is gone; finish() still settles below
        finally:
            finish()
            response.close()
        LOG.info(
            "speech stream ok model=%s chars=%d bytes=%d ms=%d",
            alias,
            len(text),
            served,
            int((time.time() - started) * 1000),
        )
        return True


class AppServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, address, app: Server):
        super().__init__(address, Handler)
        self.app = app
        self.voice_jobs_lock = threading.Lock()
        self.voice_jobs = None

    def handle_error(self, request, client_address):
        # A client that cancels playback or navigates away closes the socket
        # mid-response; that is not an adapter failure and needs no traceback.
        exc = sys.exc_info()[1]
        if isinstance(exc, (BrokenPipeError, ConnectionResetError)):
            return
        super().handle_error(request, client_address)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--listen", default=env("LISTEN_ADDR", "127.0.0.1:8090"))
    args = parser.parse_args()

    logging.basicConfig(
        level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s"
    )
    cfg = Config(args.listen)
    if not cfg.primary.api_key:
        raise SystemExit("VIBI_API_KEY is required")
    if not cfg.voice:
        raise SystemExit("VIBI_VOICE_ID is required")

    host, _, port = args.listen.rpartition(":")
    app = Server(cfg)
    if getattr(cfg, "official_keys_configured", ()):
        threading.Thread(
            target=app.official_account_watch, name="official-accounts", daemon=True
        ).start()
    httpd = AppServer((host or "127.0.0.1", int(port)), app)
    LOG.info(
        "listening on %s upstream=%s fallback=%s cache=%s inflight=%d retries=%d delay=%.1fs",
        args.listen, cfg.primary.base_url, cfg.fallback.configured, cfg.cache_dir, cfg.max_in_flight,
        cfg.task_retries, cfg.task_retry_delay,
    )
    httpd.serve_forever()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
