export type AgentPhase = "prompt" | "review" | "synthesis" | "image";
export type AgentStatus = "queued" | "running" | "done" | "failed";

export type AgentState = {
  id: string;
  label: string;
  phase: AgentPhase;
  status: AgentStatus;
  summary: string;
  verdict?: "pass" | "revise";
};

export type WorkflowState = {
  jobId: string;
  transcript: string;
  status: "idle" | "running" | "completed" | "failed";
  agents: AgentState[];
  finalPrompt: string;
  imageStatus: "idle" | "generating" | "ready";
  imageUrl: string;
  log: string[];
};

export type WorkflowEvent =
  | { type: "job.started"; jobId: string; transcript: string }
  | { type: "agent.started"; agentId: string }
  | { type: "agent.completed"; agentId: string; summary: string }
  | { type: "review.completed"; agentId: string; verdict: "pass" | "revise"; summary: string }
  | { type: "prompt.final"; prompt: string }
  | { type: "image.generating" }
  | { type: "image.ready"; imageUrl: string }
  | { type: "job.completed" }
  | { type: "workflow.error"; message: string };

export const initialAgents: AgentState[] = [
  {
    id: "composition",
    label: "Codex Agent 1: 構圖與鏡頭",
    phase: "prompt",
    status: "queued",
    summary: "",
  },
  {
    id: "style",
    label: "Codex Agent 2: 色彩與材質",
    phase: "prompt",
    status: "queued",
    summary: "",
  },
  {
    id: "constraints",
    label: "Codex Agent 3: 可控性與限制",
    phase: "prompt",
    status: "queued",
    summary: "",
  },
  {
    id: "quality-review",
    label: "Review Agent 1: Prompt 品質",
    phase: "review",
    status: "queued",
    summary: "",
  },
  {
    id: "risk-review",
    label: "Review Agent 2: 安全與版權風險",
    phase: "review",
    status: "queued",
    summary: "",
  },
  {
    id: "synthesizer",
    label: "Synthesizer: 最終 Prompt 合併",
    phase: "synthesis",
    status: "queued",
    summary: "",
  },
];

export function createInitialState(): WorkflowState {
  return {
    jobId: "",
    transcript: "",
    status: "idle",
    agents: initialAgents.map((agent) => ({ ...agent })),
    finalPrompt: "",
    imageStatus: "idle",
    imageUrl: "",
    log: [],
  };
}

export function applyWorkflowEvent(state: WorkflowState, event: WorkflowEvent): WorkflowState {
  const updateAgent = (agentId: string, patch: Partial<AgentState>) =>
    state.agents.map((agent) => (agent.id === agentId ? { ...agent, ...patch } : agent));

  switch (event.type) {
    case "job.started":
      return {
        ...createInitialState(),
        jobId: event.jobId,
        transcript: event.transcript,
        status: "running",
        log: [`Job ${event.jobId} started`],
      };
    case "agent.started":
      return {
        ...state,
        agents: updateAgent(event.agentId, { status: "running" }),
        log: [...state.log, `${event.agentId} started`],
      };
    case "agent.completed":
      return {
        ...state,
        agents: updateAgent(event.agentId, { status: "done", summary: event.summary }),
        log: [...state.log, `${event.agentId} completed`],
      };
    case "review.completed":
      return {
        ...state,
        agents: updateAgent(event.agentId, {
          status: "done",
          verdict: event.verdict,
          summary: event.summary,
        }),
        log: [...state.log, `${event.agentId} review: ${event.verdict}`],
      };
    case "prompt.final":
      return {
        ...state,
        finalPrompt: event.prompt,
        agents: updateAgent("synthesizer", {
          status: "done",
          summary: "已合併 prompt agent 的建議，並納入 reviewer 的修正條件。",
        }),
        log: [...state.log, "final prompt ready"],
      };
    case "image.generating":
      return {
        ...state,
        imageStatus: "generating",
        log: [...state.log, "gpt-image-2 generation started"],
      };
    case "image.ready":
      return {
        ...state,
        imageStatus: "ready",
        imageUrl: event.imageUrl,
        log: [...state.log, "image ready"],
      };
    case "job.completed":
      return {
        ...state,
        status: "completed",
        log: [...state.log, "job completed"],
      };
    case "workflow.error":
      return {
        ...state,
        status: "failed",
        log: [...state.log, `error: ${event.message}`],
      };
    default:
      return state;
  }
}

function parseSseChunk(chunk: string) {
  return chunk
    .split("\n\n")
    .map((block) =>
      block
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.replace(/^data:\s?/, ""))
        .join("\n"),
    )
    .filter(Boolean);
}

export async function runServerWorkflow(
  transcript: string,
  emit: (event: WorkflowEvent) => void,
  signal: AbortSignal,
) {
  const response = await fetch("/api/workflow", {
    method: "POST",
    headers: {
      "content-type": "application/json",
    },
    body: JSON.stringify({ transcript }),
    signal,
  });

  if (!response.ok || !response.body) {
    throw new Error(`Workflow server returned ${response.status}`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }

    buffer += decoder.decode(value, { stream: true });
    const parts = buffer.split("\n\n");
    buffer = parts.pop() ?? "";

    for (const part of parseSseChunk(parts.join("\n\n"))) {
      emit(JSON.parse(part) as WorkflowEvent);
    }
  }

  for (const part of parseSseChunk(buffer)) {
    emit(JSON.parse(part) as WorkflowEvent);
  }
}

const delay = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));

function buildFinalPrompt(transcript: string) {
  return [
    transcript,
    "Cinematic editorial composition with a clear foreground, midground, and background.",
    "Precise lighting direction, tactile materials, controlled color palette, and production-ready detail.",
    "Avoid vague abstraction, unreadable text, distorted hands or faces, trademarked logos, and copyrighted character likenesses.",
    "High-resolution image, balanced contrast, clean subject hierarchy, suitable for immediate web preview.",
  ].join(" ");
}

export async function runMockWorkflow(
  transcript: string,
  emit: (event: WorkflowEvent) => void,
  signal: AbortSignal,
) {
  const jobId = `job_${Math.floor(Date.now() / 1000)}`;
  const stopIfCancelled = () => {
    if (signal.aborted) {
      throw new DOMException("Workflow cancelled", "AbortError");
    }
  };

  emit({ type: "job.started", jobId, transcript });

  const promptAgents = [
    {
      id: "composition",
      summary: "加入鏡頭焦段、視角、前中後景與視覺焦點，讓畫面更容易被模型構圖。",
    },
    {
      id: "style",
      summary: "補強光線方向、材質描述、色彩對比與整體視覺語彙。",
    },
    {
      id: "constraints",
      summary: "加入可執行限制與 negative guidance，減少模糊、文字錯誤與不可控元素。",
    },
  ];

  for (const agent of promptAgents) {
    stopIfCancelled();
    emit({ type: "agent.started", agentId: agent.id });
    await delay(620);
    stopIfCancelled();
    emit({ type: "agent.completed", agentId: agent.id, summary: agent.summary });
  }

  const reviewers = [
    {
      id: "quality-review",
      verdict: "pass" as const,
      summary: "Prompt 具體、無明顯矛盾，主體、場景、光線與限制都有清楚描述。",
    },
    {
      id: "risk-review",
      verdict: "pass" as const,
      summary: "未要求真實人物、品牌標誌或受版權保護角色；建議保留通用描述。",
    },
  ];

  for (const reviewer of reviewers) {
    stopIfCancelled();
    emit({ type: "agent.started", agentId: reviewer.id });
    await delay(700);
    stopIfCancelled();
    emit({
      type: "review.completed",
      agentId: reviewer.id,
      verdict: reviewer.verdict,
      summary: reviewer.summary,
    });
  }

  stopIfCancelled();
  emit({ type: "agent.started", agentId: "synthesizer" });
  await delay(560);
  stopIfCancelled();
  emit({ type: "prompt.final", prompt: buildFinalPrompt(transcript) });

  await delay(380);
  stopIfCancelled();
  emit({ type: "image.generating" });
  await delay(1000);
  stopIfCancelled();
  emit({
    type: "image.ready",
    imageUrl:
      "https://images.unsplash.com/photo-1497366754035-f200968a6e72?auto=format&fit=crop&w=1400&q=80",
  });
  emit({ type: "job.completed" });
}
