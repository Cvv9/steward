import { OPERATOR_APPROVAL, credentialActor, listPublicTasks, publicTask } from "./control.mjs";

const tools = [
  {
    name: "steward_apply_work_action",
    description: "Apply a versioned, idempotent action to a canonical Work Projection item and return its durable receipt.",
    inputSchema: {
      type: "object",
      properties: {
        actionId: { type: "string", minLength: 8, maxLength: 128 },
        action: { type: "string", enum: ["submit", "approve", "deny", "steer", "cancel"] },
        workItemKey: { type: "string", pattern: "^ticket:[^/\\s]+/[^#\\s]+#[0-9]+$" },
        taskId: { type: "string" },
          approvalId: { type: 'string', pattern: '^D-[a-f0-9]{10}$' },
        expectedProjectionVersion: { type: "string", pattern: "^[0-9a-f]{64}$" },
        reason: { type: "string", minLength: 3, maxLength: 1000 },
        instruction: { type: "string", maxLength: 8000 },
        source: {
          type: "object",
          properties: {
            kind: { type: "string", enum: ["api", "buzz", "forge"] },
            eventId: { type: "string", pattern: "^[0-9a-f]{64}$" },
          },
          additionalProperties: false,
        },
      },
      required: ["actionId", "action", "workItemKey", "expectedProjectionVersion", "reason"],
      additionalProperties: false,
    },
  },
  {
    name: "steward_submit_task",
    description: "Submit a bounded engineering or operations task to the Steward orchestrator.",
    inputSchema: {
      type: "object",
      properties: {
        instruction: { type: "string", minLength: 3 },
        actor: { type: "string" },
        repositories: {
          type: "array",
          items: { type: "string", pattern: "^[^/\\s]+/[^/\\s]+$" },
          maxItems: 50,
        },
        autonomy: {
          type: "object",
          properties: {
            action: { type: "string", minLength: 1 },
            service: { type: "string", minLength: 1 },
          },
          required: ["action", "service"],
          additionalProperties: false,
        },
      },
      required: ["instruction"],
      additionalProperties: false,
    },
  },
  {
    name: "steward_get_task",
    description: "Get the current status, result, approval request, and audit trail for a Steward task.",
    inputSchema: {
      type: "object",
      properties: { task_id: { type: "string" } },
      required: ["task_id"],
      additionalProperties: false,
    },
  },
  {
    name: "steward_list_tasks",
    description: "List safe Steward task summaries with bounded filters and pagination. Raw instructions, workspaces, and audit entries are excluded.",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", minLength: 1, maxLength: 50 },
        repository: { type: "string", pattern: "^[^/\\s]+/[^/\\s]+$" },
        limit: { type: "integer", minimum: 1, maximum: 100 },
        cursor: { type: "string", minLength: 1, maxLength: 2048 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "steward_steer_task",
    description: "Give an additional instruction to a non-terminal Steward task.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string" },
        instruction: { type: "string", minLength: 1 },
        actor: { type: "string" },
      },
      required: ["task_id", "instruction"],
      additionalProperties: false,
    },
  },
  {
    name: "steward_approve_task",
    description: "Approve only the exact high-risk action currently requested by a paused Steward task.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string" },
        note: { type: "string" },
          approval_id: { type: 'string', pattern: '^D-[a-f0-9]{10}$' },
        actor: { type: "string" },
      },
      required: ["task_id"],
      additionalProperties: false,
    },
  },
  {
      name: 'steward_retry_task',
      description: 'Request a linked fresh attempt for failed or interrupted work; execution still requires a fresh human decision.',
      inputSchema: { type: 'object', properties: { task_id: { type: 'string' } }, required: ['task_id'], additionalProperties: false },
    },
    {
      name: "steward_cancel_task",
    description: "Cancel a queued, running, or approval-waiting Steward task.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string" },
        reason: { type: "string" },
        actor: { type: "string" },
      },
      required: ["task_id"],
      additionalProperties: false,
    },
  },
];

function requireApprovalAuthority(credential, tool) {
  if (!credential.canApprove) {
    throw Object.assign(
      new Error(`${tool} requires the Steward approval credential`),
      { statusCode: 403 },
    );
  }
}

function textResult(value, isError = false) {
  return {
    content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

const READ_TOOLS = new Set(["steward_get_task", "steward_list_tasks"]);

export async function handleMcp(manager, payload, credential = {}, workActionService = null) {
  const id = payload?.id ?? null;
  const method = payload?.method;
  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: payload?.params?.protocolVersion || "2025-06-18",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "steward-control", version: "0.1.0" },
      },
    };
  }
  if (method === "notifications/initialized") return null;
  if (method === "ping") return { jsonrpc: "2.0", id, result: {} };
  if (method === "tools/list") {
    return { jsonrpc: "2.0", id, result: { tools: credential.readOnly ? tools.filter((tool) => READ_TOOLS.has(tool.name)) : tools } };
  }
  if (method !== "tools/call") {
    return { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } };
  }
  const name = payload?.params?.name;
  const args = payload?.params?.arguments || {};
  const actor = credentialActor(credential.identity || "credential:unknown", args.actor);
  try {
    if (credential.readOnly && !READ_TOOLS.has(name)) {
      throw Object.assign(new Error("read-only credential cannot perform this operation"), { statusCode: 403 });
    }
    let result;
    if (name === "steward_apply_work_action") {
      if (!workActionService) throw Object.assign(new Error("work actions are not configured"), { statusCode: 503 });
      result = await workActionService.apply(args, credential);
    } else if (name === "steward_submit_task") {
      result = await manager.submit({
        source: "agent-api",
        actor,
        instruction: args.instruction,
        ...(args.repositories ? { repositories: args.repositories } : {}),
        ...(args.autonomy ? { autonomy: args.autonomy } : {}),
      });
    } else if (name === "steward_get_task") {
      const task = manager.store.get(args.task_id);
      if (!task) throw Object.assign(new Error("task not found"), { statusCode: 404 });
      result = publicTask(task);
    } else if (name === "steward_list_tasks") {
      result = listPublicTasks(manager.store.list(), {
        ...(args.status !== undefined ? { status: String(args.status) } : {}),
        ...(args.repository !== undefined ? { repository: String(args.repository) } : {}),
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
        ...(args.cursor !== undefined ? { cursor: String(args.cursor) } : {}),
      });
    } else if (name === "steward_steer_task") {
      requireApprovalAuthority(credential, name);
      result = await manager.applyAction("steer", args.task_id, args.instruction, actor, { via: "mcp" });
    } else if (name === "steward_approve_task") {
      requireApprovalAuthority(credential, name);
      result = await manager.applyAction("approve", args.task_id, args.note || "", actor, { via: "mcp", [OPERATOR_APPROVAL]: true, ...(args.approval_id ? { approvalId: args.approval_id } : {}) });
    } else if (name === 'steward_retry_task') {
      result = await manager.applyAction('retry', args.task_id, '', actor, { via: 'mcp' });
    } else if (name === "steward_cancel_task") {
      result = await manager.applyAction("cancel", args.task_id, args.reason || "", actor, { via: "mcp" });
    } else {
      throw Object.assign(new Error(`unknown tool ${name}`), { statusCode: 404 });
    }
    return { jsonrpc: "2.0", id, result: textResult(result) };
  } catch (error) {
    return { jsonrpc: "2.0", id, result: textResult({ error: error.message, ...(error?.code ? { code: error.code } : {}) }, true) };
  }
}
