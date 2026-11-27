# anx-voice-mcp

Lightweight, zero-dependency open-source MCP (Model Context Protocol) server connecting AI agents (Claude Desktop, Cursor, Windsurf, Antigravity) to **anxforever.shop** for ElevenLabs speech synthesis, sound effects, voice discovery, and audio isolation.

## Requirements

- Python 3.10+ (uses standard library only — no `pip install` needed)
- An API key (`sk-...`) from `https://anxforever.shop` in the `语音-官方` group

## Configuration (Claude Desktop / Cursor / Windsurf)

Add to your MCP config JSON:

```json
{
  "mcpServers": {
    "anx-voice": {
      "command": "python3",
      "args": ["/path/to/scripts/anx-voice-mcp/server.py"],
      "env": {
        "ANX_API_KEY": "sk-your-token",
        "ANX_BASE_URL": "https://anxforever.shop"
      }
    }
  }
}
```

## Tools

- `list_voices`: Filter public & custom voices by `query`, `gender`, `language`, or `model`.
- `text_to_speech`: Generate speech MP3 (`eleven-v3` default) with optional `with_timestamps: true`, `speed`, `language`, and `audio_effects`.
- `sound_effect`: Generate foley / ambient SFX (`0.5s`–`30s`, optional `loop`).
- `isolate_audio`: Strip background music and room noise from a clip (`>= 4.6s`) before voice cloning.
