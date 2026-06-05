import { FormEvent, useMemo, useRef, useState } from "react";
import {
  CheckCircle2,
  CircleDot,
  Image,
  Loader2,
  Mic,
  MicOff,
  PauseCircle,
  Play,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import {
  AgentPhase,
  AgentState,
  applyWorkflowEvent,
  createInitialState,
  runServerWorkflow,
} from "./workflow";

const phaseLabels: Record<AgentPhase, string> = {
  prompt: "Prompt 強化",
  review: "審核",
  synthesis: "合併",
  image: "生圖",
};

const defaultPrompt = "幫我生一張未來感咖啡店主視覺，明亮、精緻、有清楚主體，適合放在網站首頁。";

function groupAgents(agents: AgentState[]) {
  return agents.reduce<Record<AgentPhase, AgentState[]>>(
    (groups, agent) => {
      groups[agent.phase].push(agent);
      return groups;
    },
    { prompt: [], review: [], synthesis: [], image: [] },
  );
}

function StatusIcon({ agent }: { agent: AgentState }) {
  if (agent.status === "done") {
    return <CheckCircle2 aria-hidden="true" />;
  }

  if (agent.status === "running") {
    return <Loader2 className="spin" aria-hidden="true" />;
  }

  return <CircleDot aria-hidden="true" />;
}

function AgentCard({ agent }: { agent: AgentState }) {
  return (
    <article className={`agent-card ${agent.status}`}>
      <div className="agent-card__header">
        <span className="agent-card__icon">
          <StatusIcon agent={agent} />
        </span>
        <div>
          <h3>{agent.label}</h3>
          <p>{agent.status === "queued" ? "等待中" : agent.status === "running" ? "執行中" : "完成"}</p>
        </div>
      </div>
      {agent.verdict ? <span className={`verdict ${agent.verdict}`}>{agent.verdict}</span> : null}
      <p className="agent-card__summary">{agent.summary || "尚未輸出。"}</p>
    </article>
  );
}

function AgentBoard({ agents }: { agents: AgentState[] }) {
  const groups = useMemo(() => groupAgents(agents), [agents]);

  return (
    <section className="workspace-panel agent-board" aria-label="Agent workflow">
      {(["prompt", "review", "synthesis"] as AgentPhase[]).map((phase) => (
        <div className="agent-group" key={phase}>
          <div className="section-title">
            {phase === "review" ? <ShieldCheck aria-hidden="true" /> : <Sparkles aria-hidden="true" />}
            <h2>{phaseLabels[phase]}</h2>
          </div>
          <div className="agent-list">
            {groups[phase].map((agent) => (
              <AgentCard agent={agent} key={agent.id} />
            ))}
          </div>
        </div>
      ))}
    </section>
  );
}

export function App() {
  const [instruction, setInstruction] = useState(defaultPrompt);
  const [workflow, setWorkflow] = useState(createInitialState);
  const [voiceStatus, setVoiceStatus] = useState<"idle" | "connecting" | "connected" | "error">("idle");
  const [voiceLog, setVoiceLog] = useState<string[]>([]);
  const [autoRunVoice, setAutoRunVoice] = useState(true);
  const abortRef = useRef<AbortController | null>(null);
  const peerRef = useRef<RTCPeerConnection | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const workflowRunningRef = useRef(false);

  const isRunning = workflow.status === "running";

  const addVoiceLog = (message: string) => {
    setVoiceLog((current) => [...current.slice(-7), message]);
  };

  const startWorkflowFromText = async (text: string) => {
    if (!text.trim() || workflowRunningRef.current) {
      return;
    }

    workflowRunningRef.current = true;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      await runServerWorkflow(
        instruction.trim(),
        (workflowEvent) => setWorkflow((current) => applyWorkflowEvent(current, workflowEvent)),
        controller.signal,
      );
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "AbortError")) {
        setWorkflow((current) =>
          applyWorkflowEvent(current, {
            type: "workflow.error",
            message: error instanceof Error ? error.message : "Unknown workflow error",
          }),
        );
      }
    } finally {
      workflowRunningRef.current = false;
    }
  };

  const runWorkflow = async (event: FormEvent) => {
    event.preventDefault();
    await startWorkflowFromText(instruction);
  };

  const stopWorkflow = () => {
    abortRef.current?.abort();
    workflowRunningRef.current = false;
    setWorkflow((current) => ({ ...current, status: "idle", log: [...current.log, "workflow cancelled"] }));
  };

  const disconnectVoice = () => {
    peerRef.current?.close();
    peerRef.current = null;
    micStreamRef.current?.getTracks().forEach((track) => track.stop());
    micStreamRef.current = null;
    setVoiceStatus("idle");
    addVoiceLog("voice disconnected");
  };

  const handleRealtimeEvent = (event: unknown) => {
    if (!event || typeof event !== "object") {
      return;
    }

    const item = event as Record<string, unknown>;
    const type = String(item.type ?? "");

    if (type === "error") {
      const error = item.error as { message?: string } | undefined;
      setVoiceStatus("error");
      addVoiceLog(error?.message ?? "Realtime error");
      return;
    }

    if (type === "session.created" || type === "session.updated") {
      addVoiceLog(type);
      return;
    }

    const transcript = typeof item.transcript === "string" ? item.transcript.trim() : "";
    if (transcript && type.includes("transcription") && type.endsWith("completed")) {
      setInstruction(transcript);
      addVoiceLog(`transcript: ${transcript}`);
      if (autoRunVoice) {
        void startWorkflowFromText(transcript);
      }
      return;
    }

    if (type === "response.done") {
      addVoiceLog("voice response done");
      return;
    }

    if (type.includes("speech_started") || type.includes("speech_stopped")) {
      addVoiceLog(type);
    }
  };

  const connectVoice = async () => {
    if (voiceStatus === "connecting" || voiceStatus === "connected") {
      return;
    }

    setVoiceStatus("connecting");
    setVoiceLog([]);

    try {
      const peer = new RTCPeerConnection();
      peerRef.current = peer;

      peer.ontrack = (event) => {
        if (audioRef.current) {
          audioRef.current.srcObject = event.streams[0];
        }
      };

      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      micStreamRef.current = stream;
      stream.getAudioTracks().forEach((track) => peer.addTrack(track, stream));

      const channel = peer.createDataChannel("oai-events");
      channel.addEventListener("open", () => {
        setVoiceStatus("connected");
        addVoiceLog("Realtime connected");
        channel.send(
          JSON.stringify({
            type: "session.update",
            session: {
              instructions:
                "You are the voice front door for an image prompt workflow. Listen to the user's image request, summarize it as a concise Traditional Chinese transcript, and keep responses short. Do not generate images yourself.",
              audio: {
                input: {
                  transcription: {
                    model: "gpt-realtime-whisper",
                  },
                },
                output: {
                  voice: "marin",
                },
              },
            },
          }),
        );
        channel.send(
          JSON.stringify({
            type: "response.create",
            response: {
              modalities: ["audio", "text"],
              instructions:
                "請用一句話說明你已經準備好接收圖片生成指令。當使用者說出需求後，請簡短確認即可。",
            },
          }),
        );
      });
      channel.addEventListener("message", (message) => {
        try {
          handleRealtimeEvent(JSON.parse(message.data));
        } catch {
          addVoiceLog("received non-JSON realtime event");
        }
      });

      const offer = await peer.createOffer();
      await peer.setLocalDescription(offer);

      const sdpResponse = await fetch("/api/realtime/connect", {
        method: "POST",
        headers: {
          "content-type": "application/sdp",
        },
        body: offer.sdp,
      });

      if (!sdpResponse.ok) {
        const payload = await sdpResponse.json().catch(() => ({}));
        throw new Error(payload.error ?? `Realtime connect failed: ${sdpResponse.status}`);
      }

      await peer.setRemoteDescription({
        type: "answer",
        sdp: await sdpResponse.text(),
      });
    } catch (error) {
      disconnectVoice();
      setVoiceStatus("error");
      addVoiceLog(error instanceof Error ? error.message : "Failed to connect voice");
    }
  };

  return (
    <main className="app-shell">
      <section className="command-strip">
        <div className="brand-block">
          <div className="brand-mark">
            <Mic aria-hidden="true" />
          </div>
          <div>
            <p className="eyebrow">Voice Codex Image Studio</p>
            <h1>語音指令後，即時展示多個 Codex agent 強化與審核 prompt</h1>
          </div>
        </div>

        <form className="command-form" onSubmit={runWorkflow}>
          <label htmlFor="instruction">共享輸入：可手打，也可由 Realtime 語音填入</label>
          <div className="input-row">
            <textarea
              id="instruction"
              value={instruction}
              onChange={(event) => setInstruction(event.target.value)}
              rows={3}
            />
            <div className="button-stack">
              <button className="secondary-button" disabled={voiceStatus === "connecting" || voiceStatus === "connected"} onClick={connectVoice} type="button">
                {voiceStatus === "connecting" ? <Loader2 className="spin" aria-hidden="true" /> : <Mic aria-hidden="true" />}
                Voice
              </button>
              <button className="primary-button" disabled={isRunning} type="submit">
                <Play aria-hidden="true" />
                Run
              </button>
            </div>
          </div>
          <div className="inline-controls">
            <button className="secondary-button compact-button" disabled={voiceStatus === "idle"} onClick={disconnectVoice} type="button">
              <MicOff aria-hidden="true" />
              Disconnect
            </button>
            <button className="secondary-button compact-button" disabled={!isRunning} onClick={stopWorkflow} type="button">
              <PauseCircle aria-hidden="true" />
              Stop
            </button>
            <label className="toggle-row">
              <input checked={autoRunVoice} onChange={(event) => setAutoRunVoice(event.target.checked)} type="checkbox" />
              Auto run voice
            </label>
            <span className={`voice-pill ${voiceStatus}`}>Voice: {voiceStatus}</span>
          </div>
          <ol className="voice-log">
            {voiceLog.map((item, index) => (
              <li key={`${item}-${index}`}>{item}</li>
            ))}
          </ol>
        </form>
      </section>
      <audio ref={audioRef} autoPlay />

      <section className="status-bar" aria-label="Job status">
        <div>
          <span>Job</span>
          <strong>{workflow.jobId || "not started"}</strong>
        </div>
        <div>
          <span>Status</span>
          <strong>{workflow.status}</strong>
        </div>
        <div>
          <span>Transcript</span>
          <strong>{workflow.transcript || "等待下一個指令"}</strong>
        </div>
      </section>

      <div className="workspace-grid">
        <AgentBoard agents={workflow.agents} />

        <aside className="result-column">
          <section className="workspace-panel final-prompt">
            <div className="section-title">
              <Sparkles aria-hidden="true" />
              <h2>最終 Prompt</h2>
            </div>
            <p>{workflow.finalPrompt || "等待 prompt agents 與 reviewers 完成後合併。"}</p>
          </section>

          <section className="workspace-panel image-preview">
            <div className="section-title">
              <Image aria-hidden="true" />
              <h2>即時圖片展示</h2>
            </div>
            <div className={`preview-frame ${workflow.imageStatus}`}>
              {workflow.imageStatus === "ready" ? (
                <img alt="Generated preview" src={workflow.imageUrl} />
              ) : workflow.imageStatus === "generating" ? (
                <div className="empty-state">
                  <Loader2 className="spin" aria-hidden="true" />
                  <span>gpt-image-2 generating</span>
                </div>
              ) : (
                <div className="empty-state">
                  <Image aria-hidden="true" />
                  <span>等待圖片結果</span>
                </div>
              )}
            </div>
          </section>

          <section className="workspace-panel event-log">
            <h2>Event Stream</h2>
            <ol>
              {workflow.log.map((item, index) => (
                <li key={`${item}-${index}`}>{item}</li>
              ))}
            </ol>
          </section>
        </aside>
      </div>
    </main>
  );
}
