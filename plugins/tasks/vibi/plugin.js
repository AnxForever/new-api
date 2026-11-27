// Vibi async voice jobs run as ordinary owner-bound New API tasks. Supplier
// credentials remain inside the private adapter; this plugin stores only
// bounded estimates, status and the private adapter job id for dubbing.

const ELEVEN_V4_MODEL = ["eleven", "v4"].join("_");
const ELEVEN_V4_TURBO_MODEL = ELEVEN_V4_MODEL + "_turbo";
const MAX_CREDIT_FACT = 2147483647;
const MAX_TEXT_CHARS = 100000;
const MAX_SITE_UPLOAD_BYTES = 64 * 1024 * 1024;
const MAX_CHANGER_BYTES = 50 * 1024 * 1024;
const MAX_CHANGER_SECONDS = 5 * 60;
const MAX_STT_SECONDS = 24 * 60 * 60;
const MAX_DUBBING_SECONDS = 9000;
const MAX_STT_PREVIEW_CHARS = 16000;
const MAX_STT_PREVIEW_WORDS = 400;
const STT_BUDGET_RATE_HEADER = "X-NewApi-Vibi-Stt-Credits-Per-Second";
const MEDIA_DURATION_HEADER = "X-NewApi-Vibi-Duration-Seconds";
const MEDIA_BYTES_HEADER = "X-NewApi-Vibi-File-Bytes";
const MEDIA_VERIFIED_HEADER = "X-NewApi-Vibi-Media-Verified";
const TASK_ID_PATTERN = /^[A-Za-z0-9_-]{8,191}$/;
const LANGUAGE_CODE_PATTERN = /^[a-z]{2,3}$/i;
const STT_FORMATS = ["srt", "txt", "html", "segmented_json"];
const STT_ENTITY_TYPES = ["pii", "phi", "pci", "other", "offensive_language"];
const STT_FORMAT_MIME = {
  srt: "application/x-subrip",
  txt: "text/plain; charset=utf-8",
  html: "text/html; charset=utf-8",
  segmented_json: "application/json",
};
const TTS_MODEL_RATIOS = {
  [ELEVEN_V4_MODEL]: 1,
  [ELEVEN_V4_TURBO_MODEL]: 0.5,
  eleven_v3: 1,
  eleven_v3_conversational: 1,
  eleven_multilingual_v2: 1,
  eleven_flash_v2_5: 0.5,
  eleven_turbo_v2_5: 0.5,
  eleven_turbo_v2: 0.5,
  eleven_flash_v2: 0.5,
  eleven_storytel_v2: 1,
  "speech-2.8-hd": 1,
  "speech-2.8-turbo": 0.6,
  "speech-2.6-hd": 1,
  "speech-2.6-turbo": 0.6,
  "speech-2.5-hd-preview": 1,
  "speech-2.5-turbo-preview": 0.6,
  "speech-02-hd": 1,
  "speech-02-turbo": 0.6,
  "speech-01-hd": 1,
  "speech-01-turbo": 0.6,
  capcut: 0.01,
};
const TTS_MODEL_LIMITS = {
  [ELEVEN_V4_MODEL]: 10000,
  [ELEVEN_V4_TURBO_MODEL]: 10000,
  eleven_v3: 5000,
  eleven_v3_conversational: 5000,
  eleven_multilingual_v2: 10000,
  eleven_flash_v2_5: 40000,
  eleven_turbo_v2_5: 40000,
  eleven_turbo_v2: 30000,
  eleven_flash_v2: 30000,
  eleven_storytel_v2: 10000,
  "speech-2.8-hd": 10000,
  "speech-2.8-turbo": 10000,
  "speech-2.6-hd": 10000,
  "speech-2.6-turbo": 10000,
  "speech-2.5-hd-preview": 10000,
  "speech-2.5-turbo-preview": 10000,
  "speech-02-hd": 10000,
  "speech-02-turbo": 10000,
  "speech-01-hd": 10000,
  "speech-01-turbo": 10000,
  capcut: 10000,
};
// ElevenLabs' legacy v2 flash/turbo models are English-only: the upstream
// requires language_code and rejects anything but "en". The studio always
// sends the UI language, so pin these models to English instead of failing.
const ELEVEN_ENGLISH_ONLY_MODELS = new Set(["eleven_flash_v2", "eleven_turbo_v2"]);
// Cantonese (yue) exists only in the v3/v4 family. The flash/turbo v2.5 and
// multilingual v2 models answer 400 "language_code 'yue' is not supported",
// so the studio offering Cantonese next to every model used to create a job
// the supplier always rejected. Fail before the task is created and charged.
const ELEVEN_CANTONESE_MODELS = new Set([
  "eleven_v3",
  "eleven_v3_conversational",
  ELEVEN_V4_MODEL,
  ELEVEN_V4_TURBO_MODEL,
]);
const MODELS = [
  "vibi-tts-async",
  "vibi-dialogue",
  "vibi-stt",
  "vibi-voice-changer",
  "vibi-dubbing",
];
const CREDIT_SCHEMA = {
  credits: {
    type: "number",
    unit: "credit",
    description: {
      en: "Estimated or supplier-reported Vibi credits",
      zh: "Vibi积分预算或供应商实际扣除量",
      "zh-TW": "Vibi點數預算或供應商實際扣除量",
    },
  },
};
const RETRY_RULES = {
  tts: { path: "/v1/history/{id}/retry", model: "vibi-tts-async" },
  dialogue: { path: "/v1/history/{id}/retry", model: "vibi-dialogue" },
  changer: { path: "/v1/voice-changer/history/{id}/retry", model: "vibi-voice-changer" },
  dubbing: { path: "/v1/voice-jobs/dubbing/{id}/retry", model: "vibi-dubbing" },
};
const ROUTE_MODELS = {
  tts: "vibi-tts-async",
  dialogue: "vibi-dialogue",
  stt: "vibi-stt",
  changer: "vibi-voice-changer",
  dubbing: "vibi-dubbing",
};

export const meta = {
  apiVersion: 1,
  key: "vibi",
  name: "Vibi Voice Jobs",
  icon: "text:Vibi",
  description: {
    en: "Owner-bound asynchronous Vibi speech jobs",
    zh: "用户私有的 Vibi 异步语音任务",
  },
  version: "1.0.0",
  author: { name: "AnxForever" },
  baseUrl: "http://127.0.0.1:8090",
  models: MODELS,
  fetchMode: "per_task",
  upstreams: ["vendor"],
  auth: "none",
  usageSchema: CREDIT_SCHEMA,
  usageProfiles: MODELS.map(function (model) {
    return {
      models: [model],
      schema: CREDIT_SCHEMA,
      examples: [{ label: model + " sample", facts: { credits: 100 } }],
    };
  }),
  routes: [
    { method: "POST", path: "/v1/voice-jobs/tts", type: "submit", action: "tts", decode: "decodeTTS", render: "renderSubmit" },
    { method: "POST", path: "/v1/voice-jobs/dialogue", type: "submit", action: "dialogue", decode: "decodeDialogue", render: "renderSubmit" },
    { method: "POST", path: "/v1/voice-jobs/stt", type: "submit", action: "stt", decode: "decodeSTT", render: "renderSubmit" },
    { method: "POST", path: "/v1/voice-jobs/changer", type: "submit", action: "changer", decode: "decodeChanger", render: "renderSubmit" },
    { method: "POST", path: "/v1/voice-jobs/dubbing", type: "submit", action: "dubbing", decode: "decodeDubbing", render: "renderSubmit" },
    { method: "POST", path: "/v1/voice-jobs/tts/:task_id/retry", type: "submit", action: "tts", decode: "decodeTTSRetry", render: "renderSubmit" },
    { method: "POST", path: "/v1/voice-jobs/dialogue/:task_id/retry", type: "submit", action: "dialogue", decode: "decodeDialogueRetry", render: "renderSubmit" },
    { method: "POST", path: "/v1/voice-jobs/changer/:task_id/retry", type: "submit", action: "changer", decode: "decodeChangerRetry", render: "renderSubmit" },
    { method: "POST", path: "/v1/voice-jobs/dubbing/:task_id/retry", type: "submit", action: "dubbing", decode: "decodeDubbingRetry", render: "renderSubmit" },
    { method: "GET", path: "/v1/voice-jobs/:kind/:task_id", type: "query", render: "renderQuery", taskIdParam: "task_id" },
    { method: "GET", path: "/v1/voice-jobs/:kind/:task_id/:artifact_key", type: "query", render: "renderQuery", taskIdParam: "task_id" },
  ],
};

function plainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return value;
}

function ownedVoice(ctx, value) {
  const requested = text(value, "voice_id", 191);
  const raw = headerValue(ctx || {}, "X-NewApi-Vibi-Resolved-Voices");
  let mapping = {};
  if (raw) {
    try { mapping = JSON.parse(raw); } catch { throw new Error("invalid server voice authorization"); }
    if (!plainObject(mapping)) throw new Error("invalid server voice authorization");
  }
  if (Object.prototype.hasOwnProperty.call(mapping, requested)) {
    return text(mapping[requested], "authorized voice_id", 191);
  }
  if (requested.toLowerCase() === "my-clone" || /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(requested)) {
    throw new Error("clone ownership must be verified by the gateway");
  }
  return requested;
}

function text(value, name, maximum, options) {
  if (typeof value !== "string") throw new Error(name + " must be a string");
  const allowContentWhitespace = Boolean(options && options.allowContentWhitespace);
  const normalized = allowContentWhitespace ? value : value.trim();
  const normalizedLength = allowContentWhitespace ? Array.from(normalized).length : normalized.length;
  const invalidControls = allowContentWhitespace
    ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/
    : /[\u0000-\u001f\u007f]/;
  if (!normalized.trim() || normalizedLength > maximum || invalidControls.test(value)) {
    throw new Error(name + " is empty or exceeds its supported length");
  }
  return normalized;
}

function finiteNumber(value, name, minimum, maximum) {
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(number) || number < minimum || number > maximum) {
    throw new Error(name + " is outside its supported range");
  }
  return number;
}

function boundedCredits(value) {
  const number = Number(String(value));
  if (!Number.isFinite(number) || Math.floor(number) !== number || number < 0 || number > MAX_CREDIT_FACT) return null;
  return number;
}

function ceilCredits(value, minimum) {
  if (!Number.isFinite(value) || value < 0 || value > MAX_CREDIT_FACT) {
    throw new Error("Vibi credit estimate is outside the supported range");
  }
  const result = Math.ceil(value);
  if (!Number.isSafeInteger(result) || result > MAX_CREDIT_FACT) {
    throw new Error("Vibi credit estimate is outside the supported range");
  }
  return Math.max(minimum ? 1 : 0, result);
}

function providerName(value) {
  const provider = String(value || "").trim().toLowerCase();
  if (!["elevenlabs", "minimax", "capcut"].includes(provider)) {
    throw new Error("provider must be elevenlabs, minimax, or capcut");
  }
  return provider;
}

function assertOnlyKeys(value, allowed, label) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new Error(label + " contains unsupported field " + key);
  }
}

function creditModel(provider, modelId) {
  if (!Object.prototype.hasOwnProperty.call(TTS_MODEL_RATIOS, modelId)) {
    throw new Error("provider/model is not in the reviewed Vibi TTS model catalog");
  }
  if (provider === "elevenlabs" && !modelId.startsWith("eleven_")) {
    throw new Error("ElevenLabs requires a reviewed eleven_* model");
  }
  if (provider === "minimax" && !modelId.startsWith("speech-")) {
    throw new Error("MiniMax requires a reviewed speech-* model");
  }
  if (provider === "capcut" && modelId !== "capcut") {
    throw new Error("CapCut requires the capcut model");
  }
  return { ratio: TTS_MODEL_RATIOS[modelId], maxCharacters: TTS_MODEL_LIMITS[modelId] };
}

function cleanVoiceSettings(settings, provider, allowElevenSpeed) {
  if (settings === undefined) return {};
  if (!plainObject(settings)) throw new Error("voice_settings must be an object");
  const allowed = provider === "elevenlabs"
    ? ["stability", "similarity_boost", "style", "use_speaker_boost", "clone_strength", ...(allowElevenSpeed === false ? [] : ["speed"])]
    : provider === "minimax"
      ? ["speed", "pitch", "vol"]
      : ["speed", "pitch"];
  assertOnlyKeys(settings, allowed, "voice_settings");
  const output = {};
  if (provider === "elevenlabs") {
    for (const key of ["stability", "similarity_boost", "style"]) {
      if (settings[key] !== undefined) output[key] = finiteNumber(settings[key], key, 0, 1);
    }
    if (settings.use_speaker_boost !== undefined) {
      if (typeof settings.use_speaker_boost !== "boolean") throw new Error("use_speaker_boost must be a boolean");
      output.use_speaker_boost = settings.use_speaker_boost;
    }
    if (allowElevenSpeed !== false && settings.speed !== undefined) output.speed = finiteNumber(settings.speed, "speed", 0.7, 1.2);
    // Only honored by professional voice clones on eleven_v4; upstream rejects
    // it otherwise, which surfaces as the task error.
    if (settings.clone_strength !== undefined) output.clone_strength = finiteNumber(settings.clone_strength, "clone_strength", 0, 1);
    return output;
  }
  output.speed = settings.speed === undefined ? 1 : finiteNumber(settings.speed, "speed", 0.5, 2);
  if (settings.pitch !== undefined) {
    const pitch = finiteNumber(settings.pitch, "pitch", -12, 12);
    if (!Number.isInteger(pitch)) throw new Error("pitch must be an integer");
    output.pitch = pitch;
  }
  if (provider === "minimax" && settings.vol !== undefined) output.vol = finiteNumber(settings.vol, "vol", 0.01, 10);
  return output;
}

function normalizeTTSConfig(input, options) {
  const provider = providerName(input.provider || (options.requireModel ? "" : "elevenlabs"));
  const modelId = options.requireModel
    ? text(input.model_id, "model_id", 64)
    : text(input.model_id || (provider === "minimax" ? "speech-2.8-hd" : provider === "capcut" ? "capcut" : "eleven_multilingual_v2"), "model_id", 64);
  const model = creditModel(provider, modelId);
  const voiceId = ownedVoice(options.context, input.voice_id);
  const language = text(input.language_code, "language_code", 64);
  const textValue = text(input.text, "text", options.textLimit || model.maxCharacters, { allowContentWhitespace: true });
  const characterCount = Array.from(textValue).length;
  if (characterCount > model.maxCharacters) throw new Error("text exceeds the selected Vibi model limit");
  const settings = cleanVoiceSettings(input.voice_settings, provider);
  const exportTranscript = options.allowExport && input.export_transcript !== undefined ? input.export_transcript : false;
  if (options.allowExport && typeof exportTranscript !== "boolean") throw new Error("export_transcript must be a boolean");
  if (!options.allowExport && input.export_transcript !== undefined) {
    throw new Error("dialogue transcript export is not documented as supported");
  }
  const estimatedCredits = ceilCredits(characterCount * model.ratio * (exportTranscript ? 1.15 : 1), true);
  const jobLanguage = provider === "elevenlabs" && ELEVEN_ENGLISH_ONLY_MODELS.has(modelId) ? "en" : language;
  // flash/turbo v2.5 and multilingual v2 cannot speak Cantonese at all, while
  // the studio lists it for every model. Reject here with the models that can,
  // so the user is never charged for a job the supplier refuses.
  if (provider === "elevenlabs" && jobLanguage.toLowerCase() === "yue" && !ELEVEN_CANTONESE_MODELS.has(modelId)) {
    throw new Error(
      "粤语（yue）只有 eleven-v3、eleven-v4、eleven-v4-turbo 能合成，当前模型不支持：" +
        "请把模型换成这三个之一，或者把语言改成别的再试"
    );
  }
  return {
    provider: provider,
    model_id: modelId,
    voice_id: voiceId,
    language_code: jobLanguage,
    text: textValue,
    voice_settings: settings,
    ...(options.allowExport ? { export_transcript: exportTranscript } : {}),
    estimated_credits: estimatedCredits,
  };
}

function requireJSONModel(ctx, expectedModel, allowedKeys) {
  if (!ctx.body || ctx.body.kind !== "json" || !plainObject(ctx.body.value)) {
    throw new Error("JSON object required");
  }
  const value = ctx.body.value;
  if (value.model !== undefined && value.model !== expectedModel) {
    throw new Error("the selected Vibi job model does not match the operation");
  }
  assertOnlyKeys(value, allowedKeys, "request");
  return value;
}

function requestRetry(ctx, expectedModel, action) {
  const taskId = String((ctx.params || {}).task_id || "").trim();
  if (!TASK_ID_PATTERN.test(taskId)) throw new Error("retry requires a valid public task id");
  return {
    kind: "submit",
    model: expectedModel,
    action: action,
    originTaskIds: [taskId],
    requestBody: { operation: "retry" },
  };
}

function formFields(ctx) {
  if (!ctx.body || ctx.body.kind !== "multipart" || !plainObject(ctx.body.fields)) {
    throw new Error("multipart form body required");
  }
  return ctx.body.fields;
}

function optionalValues(form, key, maximumCount, maximumLength) {
  const raw = form[key];
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > maximumCount) throw new Error("invalid " + key);
  return raw.map((value) => {
    if (typeof value !== "string" || value.length > maximumLength || /[\u0000-\u001f]/.test(value)) {
      throw new Error("invalid " + key);
    }
    return value.trim();
  });
}

function optionalField(form, key, maximumLength) {
  const values = optionalValues(form, key, 1, maximumLength || 512);
  return values.length ? values[0] : "";
}

function requiredField(form, key, maximumLength) {
  const value = optionalField(form, key, maximumLength);
  if (!value) throw new Error(key + " is required");
  return value;
}

function formBoolean(form, key, fallback) {
  const value = optionalField(form, key, 16).toLowerCase();
  if (!value) return fallback;
  if (value === "true" || value === "1") return true;
  if (value === "false" || value === "0") return false;
  throw new Error(key + " must be true or false");
}

function formNumber(form, key, minimum, maximum, integer) {
  const raw = optionalField(form, key, 64);
  if (!raw) return undefined;
  const value = finiteNumber(raw, key, minimum, maximum);
  if (integer && !Number.isInteger(value)) throw new Error(key + " must be an integer");
  return value;
}

function assertOptionalFormModel(form, expectedModel) {
  const value = optionalField(form, "model", 64);
  if (value && value !== expectedModel) throw new Error("the selected Vibi job model does not match the operation");
}

function verifiedMedia(ctx, fileField, maximumBytes, maximumSeconds) {
  const headers = plainObject(ctx.requestHeaders) || {};
  const readHeader = (name) => {
    const key = Object.keys(headers).find((item) => item.toLowerCase() === name.toLowerCase());
    return key ? headers[key] : "";
  };
  if (String(readHeader(MEDIA_VERIFIED_HEADER)) !== "1") {
    throw new Error("server-verified media metadata is required");
  }
  const bytes = Number(readHeader(MEDIA_BYTES_HEADER));
  const seconds = Number(readHeader(MEDIA_DURATION_HEADER));
  if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > maximumBytes) {
    throw new Error("uploaded file exceeds this site's size limit");
  }
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > maximumSeconds) {
    throw new Error("verified media duration is invalid or exceeds this site's limit");
  }
  const body = plainObject(ctx.body) || {};
  const files = Array.isArray(body.files)
    ? body.files
    : Array.isArray(ctx.files)
      ? ctx.files
      : [];
  if (files.length !== 1 || files[0].field !== fileField || Number(files[0].size) !== bytes || !files[0].ref) {
    throw new Error("upload does not match the server-verified file metadata");
  }
  return {
    file_ref: files[0].ref,
    filename: String(files[0].filename || "upload").slice(0, 191),
    content_type: String(files[0].mimeType || "application/octet-stream").slice(0, 127),
    file_bytes: bytes,
    media_duration_seconds: seconds,
  };
}

function sttFormats(form) {
  const values = optionalValues(form, "additional_formats", STT_FORMATS.length, 32).filter(Boolean);
  for (const value of values) {
    if (!STT_FORMATS.includes(value)) throw new Error("unsupported additional_formats value");
  }
  return Array.from(new Set(values));
}

function normalizeSttOptions(form) {
  const language = requiredField(form, "language_code", 3).toLowerCase();
  if (!LANGUAGE_CODE_PATTERN.test(language)) throw new Error("language_code must be an ISO-639-1 or ISO-639-3 code");
  const granularity = optionalField(form, "timestamps_granularity", 16) || "word";
  if (!["none", "word", "character"].includes(granularity)) throw new Error("unsupported timestamps_granularity");
  const diarize = formBoolean(form, "diarize", false);
  const multiChannel = formBoolean(form, "use_multi_channel", false);
  if (diarize && multiChannel) throw new Error("diarize and use_multi_channel cannot be enabled together");
  const numSpeakers = formNumber(form, "num_speakers", 1, 32, true);
  const diarizationThreshold = formNumber(form, "diarization_threshold", 0, 1.5, false);
  if ((numSpeakers !== undefined || diarizationThreshold !== undefined) && !diarize) {
    throw new Error("num_speakers and diarization_threshold require diarize=true");
  }
  const temperature = formNumber(form, "temperature", 0, 2, false);
  const seed = formNumber(form, "seed", 0, 2147483647, true);
  const fileFormat = optionalField(form, "file_format", 32) || "other";
  if (!["other", "pcm_s16le_16"].includes(fileFormat)) throw new Error("unsupported file_format");
  const keyterms = optionalValues(form, "keyterms", 1000, 49).filter(Boolean);
  const detection = optionalValues(form, "entity_detection", STT_ENTITY_TYPES.length + 1, 32).filter(Boolean);
  const redaction = optionalValues(form, "entity_redaction", STT_ENTITY_TYPES.length + 1, 32).filter(Boolean);
  for (const value of detection) {
    if (value !== "all" && !STT_ENTITY_TYPES.includes(value)) throw new Error("unsupported entity_detection value");
  }
  for (const value of redaction) {
    if (value !== "all" && !STT_ENTITY_TYPES.includes(value)) throw new Error("unsupported entity_redaction value");
    if (!detection.includes(value) && !detection.includes("all")) {
      throw new Error("entity_redaction values must be included in entity_detection");
    }
  }
  const redactionMode = optionalField(form, "entity_redaction_mode", 32) || "enumerated_entity_type";
  if (!["redacted", "entity_type", "enumerated_entity_type"].includes(redactionMode)) {
    throw new Error("unsupported entity_redaction_mode");
  }
  if (redaction.length && !detection.length) throw new Error("entity_redaction requires entity_detection");
  const numbersFormat = optionalField(form, "numbers_format", 16);
  if (numbersFormat && !["digits", "words"].includes(numbersFormat)) {
    throw new Error("unsupported numbers_format");
  }
  const secondaryLanguages = optionalValues(form, "secondary_language_codes", 10, 3);
  for (const code of secondaryLanguages) {
    if (!LANGUAGE_CODE_PATTERN.test(code)) throw new Error("secondary_language_codes must be ISO-639-1 or ISO-639-3 codes");
  }
  const transcriptEdit = optionalField(form, "transcript_edit", 2000);
  if (transcriptEdit && (detection.length || redaction.length || multiChannel)) {
    throw new Error("transcript_edit cannot be combined with entity_detection, entity_redaction or use_multi_channel");
  }
  const formats = sttFormats(form);
  if (formats.length && (!diarize || granularity === "none")) {
    throw new Error("additional_formats requires diarize=true and timestamps_granularity=word or character");
  }
  return {
    language_code: language,
    timestamps_granularity: granularity,
    diarize: diarize,
    ...(numSpeakers !== undefined ? { num_speakers: numSpeakers } : {}),
    ...(diarizationThreshold !== undefined ? { diarization_threshold: diarizationThreshold } : {}),
    tag_audio_events: formBoolean(form, "tag_audio_events", true),
    no_verbatim: formBoolean(form, "no_verbatim", false),
    ...(temperature !== undefined ? { temperature: temperature } : {}),
    ...(seed !== undefined ? { seed: seed } : {}),
    file_format: fileFormat,
    use_multi_channel: multiChannel,
    ...(keyterms.length ? { keyterms: keyterms } : {}),
    ...(detection.length ? { entity_detection: detection } : {}),
    ...(redaction.length ? { entity_redaction: redaction } : {}),
    ...(redaction.length ? { entity_redaction_mode: redactionMode } : {}),
    ...(numbersFormat ? { numbers_format: numbersFormat } : {}),
    ...(secondaryLanguages.length ? { secondary_language_codes: secondaryLanguages.map((code) => code.toLowerCase()) } : {}),
    ...(transcriptEdit ? { transcript_edit: transcriptEdit } : {}),
    ...(formats.length ? { additional_formats: formats } : {}),
    artifact_formats: formats,
  };
}

function parseDialogueText(script, speakers) {
  const names = Object.keys(speakers);
  if (names.length < 2 || names.length > 32) throw new Error("dialogue needs 2 to 32 configured speakers");
  const counts = Object.fromEntries(names.map((name) => [name, 0]));
  const used = new Set();
  let active = "";
  for (const line of script.split(/\r?\n/)) {
    const turn = /^([^:\r\n]+):[ \t]*(.*)$/.exec(line);
    if (turn) {
      active = turn[1];
      if (!Object.prototype.hasOwnProperty.call(speakers, active)) throw new Error("dialogue uses an unconfigured speaker");
      used.add(active);
      counts[active] += Array.from(turn[2]).length;
    } else {
      if (!active && line.trim()) throw new Error("dialogue lines must start with SpeakerName:");
      if (active) counts[active] += Array.from(line).length;
    }
  }
  if (used.size < 2 || names.some((name) => !used.has(name))) {
    throw new Error("dialogue must use every configured speaker and at least two different speakers");
  }
  return counts;
}

function decodeTTS(ctx) {
  const input = requireJSONModel(ctx, "vibi-tts-async", [
    "model", "provider", "model_id", "voice_id", "text", "language_code", "voice_settings", "export_transcript",
  ]);
  const job = normalizeTTSConfig(input, { allowExport: true, textLimit: MAX_TEXT_CHARS, context: ctx });
  return { kind: "submit", model: "vibi-tts-async", action: "tts", requestBody: { model: "vibi-tts-async", ...job } };
}

function decodeDialogue(ctx) {
  const input = requireJSONModel(ctx, "vibi-dialogue", ["model", "text", "speakers", "pause_between_turns"]);
  const script = text(input.text, "dialogue text", MAX_TEXT_CHARS, { allowContentWhitespace: true });
  const inputSpeakers = plainObject(input.speakers);
  if (!inputSpeakers) throw new Error("speakers must be an object");
  const speakerNames = Object.keys(inputSpeakers);
  for (const name of speakerNames) text(name, "speaker name", 64);
  const counts = parseDialogueText(script, inputSpeakers);
  const speakers = {};
  let estimated = 0;
  for (const name of speakerNames) {
    const source = plainObject(inputSpeakers[name]);
    if (!source) throw new Error("each speaker configuration must be an object");
    assertOnlyKeys(source, ["provider", "voice_id", "model_id", "language_code", "voice_settings"], "speaker");
    const job = normalizeTTSConfig({ ...source, text: "x" }, { allowExport: false, requireModel: true, textLimit: MAX_TEXT_CHARS, context: ctx });
    const model = creditModel(job.provider, job.model_id);
    if (counts[name] > model.maxCharacters) throw new Error("a speaker's dialogue exceeds the selected model limit");
    estimated += counts[name] * model.ratio;
    speakers[name] = {
      provider: job.provider,
      model_id: job.model_id,
      voice_id: job.voice_id,
      language_code: job.language_code,
      voice_settings: job.voice_settings,
    };
  }
  return {
    kind: "submit",
    model: "vibi-dialogue",
    action: "dialogue",
    requestBody: {
      model: "vibi-dialogue",
      text: script,
      speakers: speakers,
      pause_between_turns: finiteNumber(input.pause_between_turns === undefined ? 0 : input.pause_between_turns, "pause_between_turns", 0, 3),
      estimated_credits: ceilCredits(estimated, true),
    },
  };
}

function headerValue(ctx, name) {
  const headers = plainObject(ctx.requestHeaders) || {};
  const key = Object.keys(headers).find((item) => item.toLowerCase() === name.toLowerCase());
  return key ? headers[key] : "";
}

function decodeSTT(ctx) {
  const form = formFields(ctx);
  assertOptionalFormModel(form, "vibi-stt");
  const media = verifiedMedia(ctx, "file", MAX_SITE_UPLOAD_BYTES, MAX_STT_SECONDS);
  const rate = Number(headerValue(ctx, STT_BUDGET_RATE_HEADER));
  if (!Number.isFinite(rate) || rate <= 0 || rate > 1000) {
    throw new Error("Vibi STT pre-consumption budget is not configured");
  }
  const options = normalizeSttOptions(form);
  const estimate = ceilCredits(media.media_duration_seconds * rate, true);
  return {
    kind: "submit",
    model: "vibi-stt",
    action: "stt",
    requestBody: {
      model: "vibi-stt",
      ...media,
      ...options,
      estimated_credits: estimate,
    },
  };
}

function decodeChanger(ctx) {
  const form = formFields(ctx);
  assertOptionalFormModel(form, "vibi-voice-changer");
  const media = verifiedMedia(ctx, "audio", MAX_CHANGER_BYTES, MAX_CHANGER_SECONDS);
  const voiceId = ownedVoice(ctx, requiredField(form, "voice_id", 64));
  if (!/^[A-Za-z0-9]{12,32}$/.test(voiceId) || !/[A-Za-z]/.test(voiceId)) {
    throw new Error("voice changer supports ElevenLabs voice IDs only");
  }
  const modelId = optionalField(form, "model_id", 64) || "eleven_multilingual_sts_v2";
  if (!["eleven_multilingual_sts_v2", "eleven_english_sts_v2"].includes(modelId)) {
    throw new Error("unsupported ElevenLabs voice changer model");
  }
  let settings = {};
  const settingsText = optionalField(form, "voice_settings", 2048);
  if (settingsText) {
    try {
      settings = JSON.parse(settingsText);
    } catch (_error) {
      throw new Error("voice_settings must be valid JSON");
    }
  }
  settings = cleanVoiceSettings(settings, "elevenlabs", false);
  const removeNoise = formBoolean(form, "remove_background_noise", false);
  return {
    kind: "submit",
    model: "vibi-voice-changer",
    action: "changer",
    requestBody: {
      model: "vibi-voice-changer",
      ...media,
      voice_id: voiceId,
      model_id: modelId,
      remove_background_noise: removeNoise,
      voice_settings: settings,
      estimated_credits: ceilCredits(media.media_duration_seconds * 20, true),
    },
  };
}

function decodeDubbing(ctx) {
  const form = formFields(ctx);
  assertOptionalFormModel(form, "vibi-dubbing");
  const media = verifiedMedia(ctx, "file", MAX_SITE_UPLOAD_BYTES, MAX_DUBBING_SECONDS);
  const sourceLanguage = requiredField(form, "source_language", 3).toLowerCase();
  const targetLanguage = requiredField(form, "target_language", 3).toLowerCase();
  if (!LANGUAGE_CODE_PATTERN.test(sourceLanguage) || !LANGUAGE_CODE_PATTERN.test(targetLanguage)) {
    throw new Error("dubbing language codes must be ISO-639-1 or ISO-639-3 codes");
  }
  const provider = providerName(optionalField(form, "provider", 32) || "minimax");
  const voiceId = ownedVoice(ctx, requiredField(form, "voice_id", 191));
  return {
    kind: "submit",
    model: "vibi-dubbing",
    action: "dubbing",
    requestBody: {
      model: "vibi-dubbing",
      ...media,
      source_language: sourceLanguage,
      target_language: targetLanguage,
      provider: provider,
      voice_id: voiceId,
      estimated_credits: ceilCredits(media.media_duration_seconds * 50, true),
    },
  };
}

function validTaskId(value) {
  return typeof value === "string" && TASK_ID_PATTERN.test(value);
}

function resolveRetry(ctx) {
  const action = String(ctx.action || "");
  const rule = RETRY_RULES[action];
  const origins = Array.isArray(ctx.originTasks) ? ctx.originTasks : [];
  if (!rule || origins.length !== 1) throw new Error("retry requires one task owned by this Vibi account");
  const origin = origins[0];
  const data = plainObject(origin.data) || {};
  const state = plainObject(origin.state) || {};
  const estimate = boundedCredits(data.estimated_credits);
  if (!validTaskId(origin.upstreamTaskId) || origin.action !== action || data.kind !== action) {
    throw new Error("retry task does not match this Vibi operation");
  }
  if (!["SUCCESS", "FAILURE"].includes(origin.status)) {
    throw new Error("only completed or failed tasks can be retried");
  }
  if (data.billing_status === "outcome_unknown" || data.billing_status === "usage_exceeds_reserved") {
    throw new Error("this task's upstream billing outcome is unresolved and cannot be retried safely");
  }
  if (estimate === null || estimate < 1) throw new Error("the original task's safe credit budget is unavailable");
  const voiceRefs = Array.isArray(state.voice_refs)
    ? state.voice_refs.filter((item) => plainObject(item) && typeof item.voice_id === "string" && item.voice_id)
      .map((item) => ({ voice_id: item.voice_id }))
    : [];
  if (action !== "stt" && voiceRefs.length === 0) {
    throw new Error("the original task's private voice authorization is unavailable; submit a new task");
  }
  return { rule: rule, origin: origin, data: data, state: state, voiceRefs: voiceRefs, estimate: estimate };
}

function decodeTTSRetry(ctx) { return requestRetry(ctx, "vibi-tts-async", "tts"); }
function decodeDialogueRetry(ctx) { return requestRetry(ctx, "vibi-dialogue", "dialogue"); }
function decodeChangerRetry(ctx) { return requestRetry(ctx, "vibi-voice-changer", "changer"); }
function decodeDubbingRetry(ctx) { return requestRetry(ctx, "vibi-dubbing", "dubbing"); }

function taskBaseUrl(ctx) {
  const base = String(ctx.baseUrl || "").replace(/\/+$/, "");
  if (!base) throw new Error("Vibi adapter URL is unavailable");
  return base;
}

function safeRetryRequest(ctx, base) {
  const retry = resolveRetry(ctx);
  return {
    url: base + retry.rule.path.replace("{id}", encodeURIComponent(retry.origin.upstreamTaskId)),
    method: "POST",
    headers: { Accept: "application/json" },
  };
}

function appendMultipartPart(parts, name, value) {
  if (Array.isArray(value)) {
    for (const item of value) appendMultipartPart(parts, name, item);
    return;
  }
  if (value === undefined || value === null || value === "") return;
  parts.push({ name: name, value: typeof value === "string" ? value : String(value) });
}

export function buildSubmitRequest(ctx) {
  const body = plainObject(ctx.requestBody) || {};
  const base = taskBaseUrl(ctx);
  const headers = { Accept: "application/json" };
  if (body.operation === "retry") return safeRetryRequest(ctx, base);

  const paths = {
    tts: { path: "/v1/voice-jobs/tts", json: true },
    dialogue: { path: "/v1/dialogue", json: true },
    stt: { path: "/v1/speech-to-text", fileField: "file" },
    changer: { path: "/v1/voice-changer", fileField: "audio" },
    dubbing: { path: "/v1/voice-jobs/dubbing", fileField: "file" },
  };
  const operation = paths[ctx.action];
  if (!operation) throw new Error("unsupported Vibi voice job");
  if (operation.json) {
    const outgoing = { ...body };
    delete outgoing.model;
    delete outgoing.estimated_credits;
    return { url: base + operation.path, method: "POST", headers: headers, body: outgoing };
  }
  if (typeof body.file_ref !== "string" || !body.file_ref) throw new Error("verified file reference is unavailable");
  const parts = [{ name: operation.fileField, fileRef: body.file_ref, filename: body.filename }];
  const privateOrLocalFields = [
    "model", "file_ref", "filename", "content_type", "file_bytes",
    "media_duration_seconds", "estimated_credits", "credits_budget", "artifact_formats",
  ];
  for (const key of Object.keys(body)) {
    if (privateOrLocalFields.includes(key)) continue;
    appendMultipartPart(parts, key, body[key]);
  }
  return { url: base + operation.path, method: "POST", headers: headers, bodyType: "multipart", parts: parts };
}

function queryTaskId(ctx) {
  if (ctx.action === "dubbing") {
    const state = plainObject(ctx.state) || {};
    const adapterId = state.dubbing_adapter_job_id;
    if (!validTaskId(adapterId)) throw new Error("private dubbing adapter job reference is unavailable");
    return adapterId;
  }
  if (!validTaskId(ctx.taskId)) throw new Error("stored Vibi task id is invalid");
  return ctx.taskId;
}

export function buildQueryRequest(ctx) {
  const id = encodeURIComponent(queryTaskId(ctx));
  const paths = {
    tts: "/v1/history/" + id,
    dialogue: "/v1/history/" + id,
    stt: "/v1/speech-to-text/" + id,
    changer: "/v1/voice-changer/history/" + id,
    dubbing: "/v1/voice-jobs/dubbing/" + id,
  };
  if (!paths[ctx.action]) throw new Error("unsupported Vibi task kind");
  return {
    url: taskBaseUrl(ctx) + paths[ctx.action],
    method: "GET",
    headers: { Accept: "application/json" },
  };
}

function upstreamStatus(data) {
  return String(data.status || data.state || "").trim().toLowerCase();
}

function taskStatus(data) {
  if (data.outcome_unknown === true || upstreamStatus(data) === "outcome_unknown") return "IN_PROGRESS";
  const status = upstreamStatus(data);
  if (["completed", "complete", "done", "success", "succeeded", "finished"].includes(status)) return "SUCCESS";
  if (["failed", "failure", "error", "expired", "cancelled", "canceled"].includes(status)) return "FAILURE";
  if (["pending", "queued", "submitted", "processing", "running", "in_progress"].includes(status)) return "IN_PROGRESS";
  return "UNKNOWN";
}

function boundedProgress(value) {
  const number = typeof value === "number" ? value : Number(String(value || "").replace("%", ""));
  if (!Number.isFinite(number)) return undefined;
  return Math.max(0, Math.min(100, number));
}

function safeError(value) {
  if (typeof value !== "string") return "";
  return value
    .replace(/(?:sk-|tgb_|ats_live_)[A-Za-z0-9_-]{10,}/gi, "[redacted]")
    .replace(/(?:xi-api-key|authorization|api[_-]?key|password)\s*[:=]\s*[^\s,;]+/gi, "[redacted]")
    .slice(0, 512);
}

function textPresent(value) {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_TEXT_CHARS;
}

function resultOf(data) {
  return plainObject(data.result) || {};
}

function formatNames(data) {
  const result = resultOf(data);
  const formats = Array.isArray(result.additional_formats) ? result.additional_formats : [];
  const found = [];
  if (typeof result.text === "string" && result.text.length > 0) found.push("txt");
  for (const item of formats) {
    if (!plainObject(item)) continue;
    const requested = String(item.requested_format || "").toLowerCase();
    const extension = String(item.file_extension || "").toLowerCase();
    const name = requested === "segmented_json"
      ? requested
      : STT_FORMATS.includes(extension)
        ? extension
        : requested;
    if (STT_FORMATS.includes(name) && typeof item.content === "string") found.push(name);
  }
  return Array.from(new Set(found));
}

function hasOutputUrl(data, name) {
  const result = resultOf(data);
  const candidates = [result[name + "_url"], data[name + "_url"]];
  return candidates.some((candidate) => typeof candidate === "string" && candidate.length > 0);
}

function cleanWords(result) {
  if (!Array.isArray(result.words)) return undefined;
  const words = [];
  let truncated = result.words.length > MAX_STT_PREVIEW_WORDS;
  for (const word of result.words) {
    if (!plainObject(word)) continue;
    if (words.length >= MAX_STT_PREVIEW_WORDS) {
      truncated = true;
      break;
    }
    const clean = {};
    for (const key of ["start", "end", "logprob"]) {
      const value = word[key];
      if (typeof value === "number" && Number.isFinite(value)) clean[key] = value;
    }
    if (typeof word.text === "string") {
      const characters = Array.from(word.text);
      clean.text = characters.slice(0, 128).join("");
      if (characters.length > 128) truncated = true;
    }
    for (const key of ["type", "speaker_id"]) {
      const value = word[key];
      if (typeof value === "string" && value.length <= 64) clean[key] = value;
    }
    words.push(clean);
  }
  return { words: words, truncated: truncated };
}

function sttTextPreview(value) {
  if (typeof value !== "string" || value.length === 0) return undefined;
  let characterCount = 0;
  const previewCharacters = [];
  for (const character of value) {
    if (characterCount < MAX_STT_PREVIEW_CHARS) previewCharacters.push(character);
    characterCount++;
  }
  return {
    text: previewCharacters.join(""),
    characters: characterCount,
    truncated: characterCount > MAX_STT_PREVIEW_CHARS,
  };
}

function safeTaskView(rawInput, kind, context) {
  const raw = plainObject(rawInput) || {};
  const request = plainObject(context && context.requestBody) || {};
  const previous = plainObject(context && context.data) || {};
  const result = resultOf(raw);
  const data = {
    kind: kind,
    status: upstreamStatus(raw) || "pending",
    progress: boundedProgress(raw.progress),
    audio_present: hasOutputUrl(raw, "audio"),
    srt_present: hasOutputUrl(raw, "srt"),
  };
  const filename = raw.filename || raw.file_name || request.filename || previous.file_name;
  if (typeof filename === "string" && filename.length <= 191) data.file_name = filename;
  const provider = raw.provider || request.provider || previous.provider;
  if (typeof provider === "string" && provider.length <= 64) data.provider = provider;
  const modelId = raw.model_id || request.model_id || previous.model_id;
  if (typeof modelId === "string" && modelId.length <= 64) data.model_id = modelId;
  const sourceLanguage = raw.source_language || raw.source_lang || request.source_language || previous.source_language;
  if (typeof sourceLanguage === "string" && sourceLanguage.length <= 64) data.source_language = sourceLanguage;
  const targetLanguage = raw.target_language || raw.target_lang || request.target_language || previous.target_language;
  if (typeof targetLanguage === "string" && targetLanguage.length <= 64) data.target_language = targetLanguage;
  const language = raw.language_code || result.language_code || request.language_code || previous.language_code;
  if (typeof language === "string" && language.length <= 64) data.language_code = language;
  const textValue = kind === "stt" ? result.text || raw.text : raw.text || request.text || previous.text;
  if (kind === "stt") {
    const preview = sttTextPreview(textValue || previous.text);
    if (preview) {
      data.text = preview.text;
      data.text_truncated = preview.truncated || previous.text_truncated === true;
      data.transcript_characters = preview.characters;
    }
  } else if (textPresent(textValue)) {
    data.text = textValue;
  }
  if (kind === "stt") {
    const words = cleanWords(result);
    if (words) {
      data.result = {
        ...(typeof result.language_code === "string" ? { language_code: result.language_code } : {}),
        ...(typeof result.language_probability === "number" && Number.isFinite(result.language_probability) ? { language_probability: result.language_probability } : {}),
        words: words.words,
      };
      if (words.truncated) data.result.words_truncated = true;
    }
    const formats = formatNames(raw);
    if (formats.length) {
      data.artifact_formats = formats;
      data.srt_present = formats.includes("srt");
    } else if (Array.isArray(previous.artifact_formats)) {
      data.artifact_formats = previous.artifact_formats.filter((name) => STT_FORMATS.includes(name));
      data.srt_present = data.artifact_formats.includes("srt");
    }
  }
  if (kind === "dialogue" && plainObject(result)) {
    const turns = Array.isArray(result.turns) ? result.turns : Array.isArray(result.segments) ? result.segments : [];
    data.result = {
      turns: turns.slice(0, 512).map((turn) => {
        if (!plainObject(turn)) return null;
        const safe = {};
        if (typeof turn.speaker_id === "string" && turn.speaker_id.length <= 64) safe.speaker_id = turn.speaker_id;
        if (typeof turn.text === "string" && turn.text.length <= 10000) safe.text = turn.text;
        if (typeof turn.start === "number" && Number.isFinite(turn.start)) safe.start = turn.start;
        if (typeof turn.end === "number" && Number.isFinite(turn.end)) safe.end = turn.end;
        return safe;
      }).filter(Boolean),
    };
  }
  if (raw.outcome_unknown === true) data.billing_status = "outcome_unknown";
  // A null credits_deducted means "not settled yet", not a malformed report:
  // the dubbing adapter returns it on every pending job. Only a present,
  // non-null value that fails validation is a reported-usage anomaly.
  const reported = raw.credits_deducted;
  const hasReported = Object.prototype.hasOwnProperty.call(raw, "credits_deducted") && reported !== null && reported !== undefined;
  const actual = hasReported ? boundedCredits(reported) : null;
  if (hasReported && actual === null) {
    data.billing_status = "reported_usage_invalid";
  }
  const reserved = boundedCredits(request.estimated_credits);
  const previousEstimate = boundedCredits(previous.estimated_credits);
  const estimate = reserved !== null ? reserved : previousEstimate;
  if (estimate !== null) data.estimated_credits = estimate;
  if (actual !== null && estimate !== null && actual > estimate) data.billing_status = "usage_exceeds_reserved";
  if (data.audio_present !== true && previous.audio_present === true) data.audio_present = true;
  if (data.srt_present !== true && previous.srt_present === true) data.srt_present = true;
  if (!data.artifact_formats && Array.isArray(previous.artifact_formats)) data.artifact_formats = previous.artifact_formats;
  if (kind !== "stt" && !data.text && typeof previous.text === "string") data.text = previous.text;
  if (data.billing_status === undefined && previous.billing_status === "outcome_unknown") {
    data.billing_status = "outcome_unknown";
  }
  const error = raw.detail_error || raw.error || raw.message;
  if (typeof error === "string" && error) data.error = safeError(error);
  else if (typeof previous.error === "string" && upstreamStatus(raw) === "pending") data.error = previous.error;
  return data;
}

function privateVoiceRefs(kind, request) {
  const source = [];
  if (kind === "dialogue") {
    const speakers = plainObject(request.speakers) || {};
    for (const name of Object.keys(speakers)) {
      const speaker = plainObject(speakers[name]) || {};
      if (typeof speaker.voice_id === "string" && speaker.voice_id) source.push(speaker.voice_id);
    }
  } else if (["tts", "changer", "dubbing"].includes(kind) && typeof request.voice_id === "string" && request.voice_id) {
    source.push(request.voice_id);
  }
  const seen = new Set();
  return source
    .filter((voiceId) => {
      if (seen.has(voiceId)) return false;
      seen.add(voiceId);
      return true;
    })
    .map((voiceId) => ({ voice_id: voiceId }));
}

function originForRetry(ctx) {
  if (!(plainObject(ctx.requestBody) || {}).operation) return null;
  return resolveRetry(ctx);
}

export function parseSubmitResponse(ctx, response) {
  const raw = plainObject(response.body) || {};
  const origin = originForRetry(ctx);
  const id = raw.task_id || raw.id || raw.taskId;
  if (!validTaskId(id)) throw new Error("Vibi did not return a valid task id");
  const kind = String(ctx.action || "");
  const request = plainObject(ctx.requestBody) || {};
  const data = safeTaskView(raw, kind, ctx);
  const estimate = origin ? origin.estimate : boundedCredits(request.estimated_credits);
  if (estimate === null || estimate === undefined || estimate < 1) {
    throw new Error("Vibi task has no valid server-side credit budget");
  }
  data.estimated_credits = estimate;
  if (origin) {
    data.status = upstreamStatus(raw) || "pending";
    data.progress = boundedProgress(raw.progress) || 0;
    data.audio_present = false;
    data.srt_present = false;
    data.error = undefined;
    data.billing_status = "estimated";
    if (origin.data.text) data.text = origin.data.text;
    if (origin.data.file_name) data.file_name = origin.data.file_name;
    if (origin.data.provider) data.provider = origin.data.provider;
    if (origin.data.model_id) data.model_id = origin.data.model_id;
    if (origin.data.source_language) data.source_language = origin.data.source_language;
    if (origin.data.target_language) data.target_language = origin.data.target_language;
    if (origin.data.artifact_formats) data.artifact_formats = origin.data.artifact_formats;
  }
  const state = {
    kind: kind,
    estimated_credits: estimate,
  };
  const refs = origin ? origin.voiceRefs : privateVoiceRefs(kind, request);
  if (refs.length) state.voice_refs = refs;
  if (kind === "dubbing") state.dubbing_adapter_job_id = String(id);
  const actual = Object.prototype.hasOwnProperty.call(raw, "credits_deducted") ? boundedCredits(raw.credits_deducted) : null;
  if (actual !== null) state.submit_credits = actual;
  return { taskId: String(id), taskData: data, state: state };
}

function progressLabel(value) {
  const progress = boundedProgress(value);
  return progress === undefined ? undefined : String(Math.round(progress)) + "%";
}

export function parseTaskResult(ctx, responseBody) {
  const raw = plainObject(responseBody) || {};
  const status = taskStatus(raw);
  const data = safeTaskView(raw, String(ctx.action || ""), ctx);
  const progress = progressLabel(raw.progress);
  const output = { status: status, taskData: data };
  if (progress !== undefined) output.progress = progress;
  if (status === "FAILURE") output.reason = safeError(raw.detail_error || raw.error || "Vibi task failed");
  const state = Object.assign({}, plainObject(ctx.state) || {}, { kind: String(ctx.action || "") });
  const actual = Object.prototype.hasOwnProperty.call(raw, "credits_deducted") ? boundedCredits(raw.credits_deducted) : null;
  if (actual !== null) state.actual_credits = actual;
  if (data.billing_status === "usage_exceeds_reserved" || data.billing_status === "reported_usage_invalid") {
    state.billing_anomaly = data.billing_status;
  }
  if (ctx.action === "dubbing" && state.dubbing_adapter_job_id === undefined) {
    throw new Error("private dubbing adapter job reference is unavailable");
  }
  output.state = state;
  return output;
}

export function extractUsage(ctx) {
  if (ctx.usagePurpose === "billing_ratios") return null;
  const request = plainObject(ctx.requestBody) || {};
  if (request.operation === "retry") {
    return { credits: resolveRetry(ctx).estimate };
  }
  const credits = boundedCredits(request.estimated_credits);
  if (credits === null || credits < 1) throw new Error("Vibi task needs a valid bounded pre-consumption budget");
  return { credits: credits };
}

export function extractUsageOnSubmit() {
  // The job is asynchronous. Settlement waits for the task status query, where
  // the supplier's credits_deducted field can be checked against the reserve.
  return null;
}

export function extractUsageOnComplete(ctx, result, responseBody) {
  const raw = plainObject(responseBody) || {};
  if (ctx.action === "stt" && taskStatus(raw) === "FAILURE") return { credits: 0 };
  if (taskStatus(raw) !== "SUCCESS" || raw.outcome_unknown === true) return null;
  const actual = Object.prototype.hasOwnProperty.call(raw, "credits_deducted") ? boundedCredits(raw.credits_deducted) : null;
  if (actual === null) return null;
  const state = plainObject(ctx.state) || {};
  const reserved = boundedCredits(state.estimated_credits);
  if (reserved === null || actual > reserved) return null;
  return { credits: actual };
}

function artifactMIME(key) {
  return STT_FORMAT_MIME[key] || "";
}

export function listArtifacts(task) {
  if (!task || task.status !== "SUCCESS") return [];
  const data = plainObject(task.data) || {};
  const action = String(task.action || (plainObject(task.state) || {}).kind || data.kind || "");
  const artifacts = [];
  if (data.audio_present === true && ["tts", "dialogue", "changer", "dubbing"].includes(action)) {
    artifacts.push({
      key: "audio",
      type: action === "dubbing" ? "file" : "audio",
      ...(action === "dubbing" ? {} : { mimeType: "audio/mpeg" }),
    });
  }
  if (action === "dubbing" && data.srt_present === true) {
    artifacts.push({ key: "srt", type: "file", mimeType: "application/x-subrip" });
  }
  if (action === "tts" && data.srt_present === true) {
    artifacts.push({ key: "srt", type: "file", mimeType: "application/x-subrip" });
  }
  if (action === "dialogue" && data.srt_present === true) {
    artifacts.push({ key: "srt", type: "file", mimeType: "application/x-subrip" });
  }
  if (action === "stt" && Array.isArray(data.artifact_formats)) {
    for (const key of data.artifact_formats) {
      if (STT_FORMATS.includes(key)) artifacts.push({ key: key, type: "file", ...(artifactMIME(key) ? { mimeType: artifactMIME(key) } : {}) });
    }
  }
  return artifacts;
}

export function buildContentRequest(ctx) {
  const kind = String(ctx.action || "");
  const key = String(ctx.artifactKey || "");
  const state = plainObject(ctx.state) || {};
  let id = ctx.upstreamTaskId;
  let path = "";
  if (kind === "dubbing") {
    id = state.dubbing_adapter_job_id;
    if (!validTaskId(id)) throw new Error("private dubbing adapter job reference is unavailable");
    if (key === "audio" || key === "srt") path = "/v1/voice-jobs/dubbing/" + encodeURIComponent(id) + "/" + key;
  } else {
    if (!validTaskId(id)) throw new Error("stored Vibi task id is invalid");
    if ((kind === "tts" || kind === "dialogue") && (key === "audio" || key === "srt")) {
      path = "/v1/history/" + encodeURIComponent(id) + "/" + key;
    } else if (kind === "changer" && key === "audio") {
      path = "/v1/voice-changer/history/" + encodeURIComponent(id) + "/audio";
    } else if (kind === "stt" && STT_FORMATS.includes(key)) {
      path = "/v1/voice-jobs/stt/" + encodeURIComponent(id) + "/additional/" + encodeURIComponent(key);
    }
  }
  if (!path) throw new Error("artifact does not belong to this Vibi task");
  return {
    url: taskBaseUrl(ctx) + path,
    method: ctx.clientRequest && ctx.clientRequest.method === "HEAD" ? "HEAD" : "GET",
    headers: {},
  };
}

export const native = {
  decodeTTS: decodeTTS,
  decodeDialogue: decodeDialogue,
  decodeSTT: decodeSTT,
  decodeChanger: decodeChanger,
  decodeDubbing: decodeDubbing,
  decodeTTSRetry: function (ctx) { return requestRetry(ctx, "vibi-tts-async", "tts"); },
  decodeDialogueRetry: function (ctx) { return requestRetry(ctx, "vibi-dialogue", "dialogue"); },
  decodeChangerRetry: function (ctx) { return requestRetry(ctx, "vibi-voice-changer", "changer"); },
  decodeDubbingRetry: function (ctx) { return requestRetry(ctx, "vibi-dubbing", "dubbing"); },
  renderSubmit: function (_ctx, task) {
    return {
      task_id: task.task_id,
      status: task.status,
      progress: task.progress || "0%",
      data: task.data || {},
    };
  },
  renderQuery: function (ctx, task) {
    const requestedKind = String((ctx.params || {}).kind || "");
    const data = plainObject(task.data) || {};
    const actualKind = String(task.action || data.kind || "");
    if (requestedKind && requestedKind !== actualKind) throw new Error("task kind does not match this Vibi task");
    return {
      task_id: task.task_id,
      status: task.status,
      progress: task.progress || "0%",
      data: data,
      artifacts: plainObject(ctx.artifacts) || {},
      error: task.fail_reason || "",
    };
  },
  error: function (_ctx, error) {
    return { error: { code: error.code, message: error.message } };
  },
};
