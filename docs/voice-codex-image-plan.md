# Voice Codex Image Studio Plan

## Goal

Build a browser interface where a user gives a voice instruction, then watches a visible multi-agent workflow:

1. Several Codex-oriented agents discuss and strengthen the image prompt.
2. Several reviewer agents audit the prompt for quality and risk.
3. A synthesizer creates the final prompt.
4. `gpt-image-2` generates an image.
5. The page shows status, agent outputs, final prompt, and image result in real time.

## Production Architecture

```text
Browser UI
  - Realtime voice client
  - Agent timeline
  - Prompt outputs
  - Image preview

Backend Orchestrator
  - Creates Realtime ephemeral sessions
  - Receives tool calls from gpt-realtime-2
  - Starts and tracks jobs
  - Streams job events to browser via WebSocket or SSE
  - Calls Codex sessions through Codex MCP or Codex SDK
  - Calls gpt-image-2 for final image generation

Codex Layer
  - codex mcp-server exposes codex and codex-reply tools
  - Separate threads can represent prompt enhancers, reviewers, and integration agents

Image Layer
  - gpt-image-2 generates or edits images
  - Backend stores result in local assets or object storage
```

## Agent Roles

Default workflow:

- Prompt Agent 1: composition, camera, framing, scene structure.
- Prompt Agent 2: color, lighting, materials, visual style.
- Prompt Agent 3: clarity, constraints, negative guidance, production usability.
- Review Agent 1: prompt quality, specificity, contradiction checks.
- Review Agent 2: safety, brand, likeness, copyright, and policy risk checks.
- Synthesizer: merges approved suggestions into one final image prompt.

Reviewers should not directly mutate the final prompt. They return verdicts and notes. The synthesizer owns the final merge.

## Event Contract

The backend streams events like:

```json
{ "type": "job.started", "jobId": "job_123", "transcript": "..." }
{ "type": "agent.started", "jobId": "job_123", "agentId": "composition", "label": "Composition" }
{ "type": "agent.completed", "jobId": "job_123", "agentId": "composition", "summary": "..." }
{ "type": "review.completed", "jobId": "job_123", "agentId": "quality-review", "verdict": "pass", "summary": "..." }
{ "type": "prompt.final", "jobId": "job_123", "prompt": "..." }
{ "type": "image.generating", "jobId": "job_123" }
{ "type": "image.ready", "jobId": "job_123", "imageUrl": "..." }
{ "type": "job.completed", "jobId": "job_123" }
```

## Demo Scope

The first implementation started as a local prototype with simulated backend events. It now includes a direct backend workflow:

- Text input stands in for voice transcript.
- A "Run Workflow" button calls the local backend.
- The backend reads `OPENAI_API_KEY` from the process environment or `.env.local`.
- Prompt agents and reviewers call the OpenAI Responses API.
- The final image is generated with `gpt-image-2`.
- The UI shows prompt agents, reviewer agents, final prompt, and a generated-preview placeholder in real time.
- The event contract mirrors the production backend so the same UI can later be driven by Realtime tool calls.

## Next Implementation Steps

1. Replace the local simulator with a Node or Python backend that emits the same event contract.
2. Add `/realtime/session` to mint Realtime ephemeral sessions for the browser.
3. Add a Realtime tool named `start_image_prompt_workflow`.
4. Start Codex through `codex mcp-server` or Codex SDK for agent work.
5. Add `generate_image` using `gpt-image-2`.
6. Store generated images and return public or local URLs through `image.ready`.
7. Add cancellation, retry, and prompt version history.
