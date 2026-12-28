# Live (GPT-Live 1.2)

[![A paper houseplant answers a question, admires a drawing, orders coffee in Spanish and wilts in a job interview.](docs/images/live.webp)](docs/images/live.mp4)

*Houseplants are great listeners. This one talks back. [Watch with sound](docs/images/live.mp4).*

Minimal full-duplex voice and vision companion built on `gpt-live-1.2` and Cloudflare Workers.

- **Live voice + a flower that listens:** Tap to start talking. Outer petals open with your voice, inner petals with the assistant’s, with live captions.
- **One-tap visual sharing:** Switch seamlessly mid-call between **Camera** (with flip), **Screen**, and an interactive **Sketchpad** (draw, paste, or drop a photo to annotate directly over WebRTC).
- **Live visual cards & WebIQ search:** The assistant can display concise visual cards (`show_card`) for facts, formulas, language phrases (with **Hear again**), interview prompts, and clickable **Microsoft Web IQ** live web search sources.
- **Optional presets & mid-call notes:** Starts in open **General** mode by default, with lightweight presets for **Language tutor** and **Mock interview**, 39 voices, reply pace, and a mid-call text/URL composer.

<p>
  <img src="docs/images/voice-chat.png" width="270" alt="Start screen: a flower with a microphone, and presets for general, language tutor and mock interview">
  <img src="docs/images/language-tutor.png" width="270" alt="Tutor card with a Chinese phrase, pinyin, its meaning and a Hear again button">
  <img src="docs/images/sketch.png" width="270" alt="A house drawn on the sketchpad, described by the assistant in a live caption">
</p>

Active sessions end automatically after 10 minutes of inactivity (pausing while backend work runs).

## Run locally

Requires Node.js 26+, npm, and an Azure APIM gateway with `/openai/v1/live/sessions` support.

Create `.dev.vars`:

```dotenv
AZURE_OPENAI_BASE_URL=https://gateway.example.com/general/openai/v1
AZURE_OPENAI_API_KEY=your-apim-subscription-key
```

```bash
npm ci
npm run dev
```

Open http://localhost:8787.

## Configuration

| Environment variable | Value |
| --- | --- |
| `AZURE_OPENAI_BASE_URL` | APIM gateway URL ending in `/openai/v1`. |
| `AZURE_OPENAI_API_KEY` | APIM subscription key. |
| `AZURE_OPENAI_DEPLOYMENT_NAME` | Defaults to `gpt-live-1.2`. |
| `AZURE_OPENAI_REASONING_DEPLOYMENT_NAME` | Defaults to `gpt-6-luna`. |
| `WEBIQ_API_KEY` | Optional server secret. Enables Microsoft Web IQ live web search and webpage reading through Responses MCP. |
| `WEBIQ_MCP_URL` | Optional clean HTTPS endpoint. Defaults to `https://api.microsoft.ai/v3/mcp`. |
| `INCLUDE_INPUT_AUDIO` | Optional (`true`/`false`). Forwards caller turn audio to audio-capable backend reasoning models (such as `gpt-6.3-astra`). |

## Deploy (Cloudflare Workers)

Project commands use the Cloudflare CLI (`cf`). `wrangler.config.ts` sets the static assets directory (`./public`) and local dev port (`8787`). `npm run build` typechecks and writes Build Output to `.cloudflare/output/v1/`.

The [deployment workflow](.github/workflows/deploy-worker.yml) deploys `main` automatically. Manual runs default to a preview dry-run.

Production is served only from its custom domain; `workers.dev` is for the preview. Each visitor can start about 5 calls a minute (`CONNECT_LIMIT` in `cloudflare.config.ts`).

- Secrets: `CLOUDFLARE_API_TOKEN`, `LIVE_PREVIEW_ENV`, `LIVE_PRODUCTION_ENV`.
- Variable: `CLOUDFLARE_ACCOUNT_ID`.

```bash
npm run deploy:preview
npm run deploy:production  # Requires main
```

## Checks

```bash
npm test
npm run test:deployment
npm run typecheck
npm run deploy:dry-run
npm run deploy:preview:dry-run
```

## Structure

| Path | Purpose |
| --- | --- |
| `src/` | Cloudflare Worker (`worker.ts`), Live session creation (`session.ts`), and prompts (`prompts.ts`). |
| `public/` | Zero-build ES module UI, audio meter, sketchpad/photo annotator, WebRTC session, and local persistence. |
| `test/` | Backend and client behavioral tests. |

[OpenAI Live guide](https://developers.openai.com/api/docs/guides/live).
