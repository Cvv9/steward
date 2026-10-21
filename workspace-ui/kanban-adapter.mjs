const STATUS_ALIASES = {
  backlog: 'triage',
  in_progress: 'running',
};

const PRIORITY_TO_NUMBER = {
  low: -10,
  med: 0,
  medium: 0,
  high: 10,
  urgent: 20,
  critical: 20,
};

export function kanbanStatus(value, fallback = 'triage') {
  const normalized = String(value || '').trim().toLowerCase();
  return STATUS_ALIASES[normalized] || normalized || fallback;
}

export function kanbanPriority(value) {
  if (Number.isFinite(Number(value))) return Number(value);
  return PRIORITY_TO_NUMBER[String(value || '').trim().toLowerCase()] ?? 0;
}

export function flattenKanbanBoard(board = {}) {
  const columns = Array.isArray(board?.columns) ? board.columns : [];
  return columns.flatMap((column) => {
    const status = kanbanStatus(column?.name, 'todo');
    const tasks = Array.isArray(column?.tasks) ? column.tasks : [];
    return tasks.map((task) => ({
      ...task,
      status: kanbanStatus(task?.status, status),
      column: kanbanStatus(task?.status, status),
      description: task?.body ?? task?.description ?? '',
    }));
  });
}

export function createKanbanPayload(input = {}) {
  const requestedStatus = kanbanStatus(input.status || input.column, 'triage');
  const body = String(input.description ?? input.body ?? '');
  const tags = Array.isArray(input.tags) ? input.tags.filter(Boolean) : [];
  const tagLine = tags.length ? `\n\nTags: ${tags.join(', ')}` : '';
  return {
    requestedStatus,
    payload: {
      title: String(input.title || '').trim(),
      body: `${body}${tagLine}`.trim() || null,
      assignee: input.assignee || null,
      tenant: input.tenant || null,
      priority: kanbanPriority(input.priority),
      triage: requestedStatus === 'triage',
      idempotency_key: input.idempotency_key || input.idempotencyKey || null,
    },
  };
}

export function updateKanbanPayload(input = {}) {
  const payload = {};
  if (input.status !== undefined || input.column !== undefined) {
    payload.status = kanbanStatus(input.status ?? input.column, 'todo');
  }
  if (input.assignee !== undefined) payload.assignee = input.assignee;
  if (input.priority !== undefined) payload.priority = kanbanPriority(input.priority);
  if (input.title !== undefined) payload.title = String(input.title);
  if (input.description !== undefined || input.body !== undefined) {
    payload.body = String(input.description ?? input.body ?? '');
  }
  if (input.result !== undefined) payload.result = input.result;
  if (input.summary !== undefined) payload.summary = input.summary;
  if (input.metadata !== undefined) payload.metadata = input.metadata;
  return payload;
}

export function needsExternalCompletionBridge(currentStatus, requestedStatus) {
  if (kanbanStatus(requestedStatus, '') !== 'done') return false;
  return ['triage', 'todo', 'scheduled'].includes(kanbanStatus(currentStatus, ''));
}

export async function applyKanbanUpdate(dashFetch, taskPath, patch) {
  if (['done', 'blocked'].includes(patch.status)) {
    const current = await dashFetch(taskPath);
    if (patch.status === 'done' && current?.task?.status === 'done') {
      const { status, ...fields } = patch;
      return Object.keys(fields).length ? dashFetch(taskPath, { method: 'PATCH', body: fields }) : current;
    }
    if (patch.status === 'blocked' && ['done', 'archived'].includes(current?.task?.status)) {
      // Native triage performs the reopen event and dependency invalidation.
      // Keep imported work non-dispatchable throughout the bridge.
      await dashFetch(taskPath, { method: 'PATCH', body: { status: 'triage' } });
    } else if (needsExternalCompletionBridge(current?.task?.status, patch.status)) {
      await dashFetch(taskPath, { method: 'PATCH', body: {
        status: 'blocked', block_reason: 'External system reported completion; staging an authoritative reconciliation.',
      } });
    }
  }
  return dashFetch(taskPath, { method: 'PATCH', body: patch });
}

export function isAuthoritativeDonePhase(phase) {
  return ['verified', 'closed'].includes(String(phase || '').trim().toLowerCase());
}

export function shouldPatchCreatedTask(requestedStatus, createdTask = {}) {
  const actual = kanbanStatus(createdTask?.status, requestedStatus === 'triage' ? 'triage' : 'todo');
  return requestedStatus !== actual && !['running', 'done', 'archived'].includes(requestedStatus);
}
