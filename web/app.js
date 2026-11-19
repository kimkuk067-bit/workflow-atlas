const token = document.querySelector('meta[name="room-token"]').content;

const $ = selector => document.querySelector(selector);

const labels = { queued: '대기열', retry_wait: '재시도 대기', recovery_required: '결과 확인 후 재개 필요', waiting: '대기', starting: '연결 중', running: '진행 중', awaiting_approval: '확인 필요', stopping: '중단 요청 중', stopped: '중단', interrupted: '종료로 중단', completed: '검증 통과', needs_changes: '수정 필요', failed: '실패' };

let inventory = null;

let live = true;

let approvalKey = '';

let previousStatus = '';

let selectedFile = '';

let eventsKey = '';

let workflows = [];

let queueKey = '';

let workflowKey = '';

let historyKey = '';

let submitting = false;

let requestId = crypto.randomUUID();

async function api(url, body) {
  const response = await fetch(url, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'x-room-token': token, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  if (!response.ok) {
    const error = await response.json();

    throw new Error(error.error || '요청에 실패했습니다.');
  }

  return response;
}

async function json(url, body) {
  return (await api(url, body)).json();
}

function handle(action) {
  return async () => {
    $('#error').textContent = '';

    try {
      await action();
    } catch (error) {
      $('#error').textContent = error.message;
    }
  };
}

function node(tag, text, className) {
  const element = document.createElement(tag);
  element.textContent = text;

  if (className) {
    element.className = className;
  }

  return element;
}

function button(text, action) {
  const element = node('button', text);
  element.onclick = handle(action);

  return element;
}

function fillModels(next) {
  inventory = next;
  $('#auth').textContent = next.auth === 'chatgpt' ? 'ChatGPT 로그인 연결됨' : `로그인 확인 필요: ${next.auth}`;

  if ($('#model').options.length > 1) {
    return;
  }

  $('#model').replaceChildren(...next.models.map(model => {
    const option = node('option', model.displayName);
    option.value = model.model;
    option.selected = model.isDefault;

    return option;
  }));
  fillEfforts();
}

function fillEfforts() {
  const model = inventory?.models.find(item => item.model === $('#model').value);

  if (!model) {
    return;
  }

  $('#effort').replaceChildren(...model.supportedReasoningEfforts.map(item => {
    const option = node('option', item.reasoningEffort);
    option.value = item.reasoningEffort;
    option.selected = item.reasoningEffort === 'medium';

    return option;
  }));
}

function formatResult(result) {
  const lines = [result.summary];

  if (result.criteria?.length) {
    lines.push('완료 조건별 확인', ...result.criteria.map(item => `${item.passed ? '통과' : '미충족'} · ${item.condition} · ${item.evidence}`), '');
  }

  for (const [key, title] of [['steps', '진행 계획'], ['acceptance', '완료 조건'], ['files', '결과 파일'], ['evidence', '실행 근거'], ['checks', '검증 근거'], ['issues', '남은 문제']]) {
    if (result[key]?.length) {
      lines.push('', title, ...result[key].map((value, index) => `${index + 1}. ${value}`));
    }
  }

  return lines.join('\n');
}

function render(run) {
  if (!run) {
    return;
  }

  $('#status').textContent = (live ? '' : '저장 기록 · ') + (labels[run.status] || run.status);
  $('#usage').textContent = `토큰 ${(run.tokens || 0).toLocaleString()} (캐시 포함)`;
  $('#recovery-actions').replaceChildren();

  if (['stopped', 'interrupted', 'failed', 'needs_changes', 'recovery_required'].includes(run.status)) {
    $('#recovery-actions').append(node('p', `${run.topic} · 완료된 역할을 유지하고 다음 미완료 역할부터 이어갑니다.`, 'muted'), button('이 작업 재개', async () => {
      await json('/api/resume', { id: run.id });
      live = true;
      await refresh();
    }));
  }

  if (run.error) {
    $('#error').textContent = run.error;
  }

  for (const role of run.roles) {
    const card = $('#role-' + role.id);
    card.dataset.state = role.status;
    card.querySelector('.role-state').textContent = role.status === 'completed' ? '완료' : labels[role.status] || role.status;
    const output = role.result ? formatResult(role.result) : role.text || '다음 순서를 기다립니다.';
    const element = card.querySelector('.role-output');

    if (element.textContent !== output) {
      element.textContent = output;
    }
  }

  const events = run.events || [];
  const nextEventsKey = run.id + ':' + events.map(event => event.time + event.phase).join(',');

  if (eventsKey !== nextEventsKey) {
    eventsKey = nextEventsKey;
    renderEvents(events);
  }

  renderApprovals(live ? run.approvals || [] : []);
}

function renderEvents(events) {
  $('#events').replaceChildren(...events.slice(-40).map(event => {
    const details = node('details', '', 'event');
    const title = `${new Date(event.time).toLocaleTimeString()} · ${event.role} · ${event.item.type} · ${event.phase === 'item/completed' ? '완료' : '시작'}`;
    details.append(node('summary', title), node('pre', JSON.stringify(event.item, null, 2)));

    return details;
  }));

  if (!events.length) {
    $('#events').textContent = '아직 도구 사용 기록이 없습니다.';
  }

}

function renderApprovals(requests) {
  const key = requests.map(request => request.params.threadId + ':' + request.id).join(',');

  if (key === approvalKey) {
    return;
  }

  approvalKey = key;
  $('#approvals').replaceChildren();

  for (const request of requests) {
    const card = node('article', '', 'panel approval');
    card.append(node('h2', '사용자 확인이 필요합니다'));

    const params = request.params;
    card.append(node('p', params.reason || params.message || request.method));

    const detail = node('details', '');
    detail.append(node('summary', '명령·변경 내용 보기'), node('pre', JSON.stringify({ request: params, tool: request.toolDetails }, null, 2)));
    card.append(detail);

    const answers = new Map();

    for (const question of params.questions || []) {
      const label = node('label', question.question || question.header);
      const field = document.createElement('input');
      field.type = 'text';
      field.placeholder = (question.options || []).map(option => option.label).join(' / ');
      label.append(field);
      card.append(label);
      answers.set(question.id, field);
    }

    const formFields = new Map();

    for (const [name, property] of Object.entries(params.requestedSchema?.properties || {})) {
      const label = node('label', property.title || property.description || name);
      const field = document.createElement('input');
      field.type = 'text';
      label.append(field);
      card.append(label);
      formFields.set(name, { field, property });
    }

    if (params.url) {
      const link = node('a', '서비스에서 확인하기');

      if (/^https?:\/\//.test(params.url)) {
        link.href = params.url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        card.append(link);
      }
    }

    const actions = node('div', '', 'approval-actions');
    actions.append(button('허용 / 답변 보내기', async () => {
      const content = {};

      for (const [name, item] of formFields) {
        content[name] = item.field.value;

        if (item.property.type === 'boolean') {
          content[name] = item.field.value === 'true';
        } else if (['number', 'integer'].includes(item.property.type)) {
          content[name] = Number(item.field.value);
        }
      }

      await json('/api/answer', {
        id: request.id, decision: 'accept', content,
        runId: request.runId, turnId: request.turnId,
        answers: Object.fromEntries([...answers].map(([id, field]) => [id, { answers: [field.value] }])),
      });
      await refresh();
    }), button('거절', async () => {
      await json('/api/answer', { id: request.id, runId: request.runId, turnId: request.turnId, decision: 'decline' });
      await refresh();
    }));
    card.append(actions);
    $('#approvals').append(card);
  }
}

async function refresh() {
  const state = await json('/api/state');
  $('#workspace').textContent = state.workspace;
  $('#workspace').title = state.workspace;

  if (state.inventory) {
    fillModels(state.inventory);
  }

  const active = ['starting', 'running', 'awaiting_approval', 'stopping', 'retry_wait'].includes(state.run?.status);
  $('#start').disabled = submitting;
  $('#stop').disabled = !active || state.run?.status === 'stopping';

  if (live) {
    render(state.run);
  } else {
    renderApprovals(state.run?.approvals || []);
  }

  renderQueue(state.queue);
  renderWorkflows(state.workflows);
  $('#queue-error').textContent = state.queueError || '';

  const nextHistoryKey = JSON.stringify([state.queue, state.run?.id, state.run?.status]);

  if (historyKey !== nextHistoryKey) {
    historyKey = nextHistoryKey;
    await refreshHistory();
  }

  if (state.run?.status !== previousStatus) {
    previousStatus = state.run?.status;
    await refreshFiles();
  }
}

async function refreshFiles() {
  const files = await json('/api/files');
  $('#files').replaceChildren(...files.map(filename => button(filename, () => openFile(filename))));

  if (!files.length) {
    $('#files').textContent = '아직 파일이 없습니다.';
  }
}

async function openFile(filename) {
  selectedFile = filename;
  $('#preview').hidden = true;
  $('#preview').removeAttribute('src');

  const response = await api('/api/file?path=' + encodeURIComponent(filename));
  const bytes = await response.arrayBuffer();
  const textFiles = /\.(txt|md|html?|css|js|mjs|json|csv|py|ps1|xml|svg|ya?ml)$/i.test(filename);
  $('#file-content').textContent = textFiles ? new TextDecoder().decode(bytes).slice(0, 100_000) : `${filename} · ${bytes.byteLength.toLocaleString()} bytes`;
  $('#file-actions').replaceChildren(button('다운로드', () => {
    const url = URL.createObjectURL(new Blob([bytes]));
    const link = document.createElement('a');
    link.href = url;
    link.download = filename.split('/').pop();
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }));

  if (/\.html?$/i.test(filename)) {
    $('#file-actions').append(button('HTML 미리보기 실행', async () => {
      const result = await json('/api/preview', { path: selectedFile });
      $('#preview').src = result.url;
      $('#preview').hidden = false;
    }));
    $('#file-actions').append(node('span', '문서의 스크립트와 외부 리소스를 실행합니다.', 'muted'));
  }
}

$('#connect').onclick = handle(async () => {
  $('#auth').textContent = '연결 중…';
  fillModels(await json('/api/connect', {}));
});

$('#model').onchange = fillEfforts;

$('#start').onclick = handle(async () => {
  if (submitting) {
    return;
  }

  submitting = true;
  $('#start').disabled = true;

  try {
    const saved = await json('/api/start', { topic: $('#topic').value, model: $('#model').value, effort: $('#effort').value, ...workflowInput(), requestId });
    requestId = crypto.randomUUID();
    $('#error').textContent = saved.duplicate ? '같은 요청 또는 진행 중인 같은 작업이 있어 기존 작업을 유지했습니다.' : '';
    live = true;
    await refresh();
  } finally {
    submitting = false;
    $('#start').disabled = false;
  }
});

$('#stop').onclick = handle(async () => { await json('/api/stop', {}); await refresh(); });

$('#live').onclick = handle(async () => { live = true; await refresh(); });

$('#files-refresh').onclick = handle(refreshFiles);

async function refreshHistory() {
  const runs = await json('/api/history');
  $('#history').replaceChildren(...runs.map(run => button(`${labels[run.status] || run.status} · ${run.topic.slice(0, 100)}`, async () => {
    const saved = await json('/api/run?id=' + run.id);
    live = false;
    render(saved);
  })));
}

$('#history-refresh').onclick = handle(refreshHistory);

$('#integrations').onclick = handle(async () => {
  $('#integration-list').textContent = '현재 Codex 설정의 연결 상태를 조회하고 있습니다…';

  const groups = await json('/api/integrations', {});
  $('#integration-list').textContent = groups.map(group => {
    if (group.error) {
      return `${group.kind}: 조회 실패 · ${group.error}`;
    }

    const items = group.items.map(item => `${item.name} · ${item.authStatus ?? (item.enabled ? '활성' : '사용자 설정에서 비활성')}`);

    return `${group.kind}\n${items.join('\n') || '조회된 항목 없음'}${group.nextCursor ? '\n추가 항목 있음' : ''}${group.warnings?.length ? '\n일부 목록 조회 경고: ' + JSON.stringify(group.warnings) : ''}`;
  }).join('\n\n');
});

$('#upload').onchange = handle(async () => {
  for (const file of $('#upload').files) {
    if (file.size > 8_000_000) {
      throw new Error('첨부 파일은 각각 8 MB 이하여야 합니다.');
    }

    const content = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result.split(',')[1]);
      reader.onerror = () => reject(new Error('첨부 파일을 읽을 수 없습니다.'));
      reader.readAsDataURL(file);
    });

    const saved = await json('/api/upload', { name: file.name, content });
    $('#topic').value += `\n참고 파일: ${saved.path}`;
  }

  $('#upload').value = '';
  requestId = crypto.randomUUID();
  await refreshFiles();
});

function workflowInput() {
  return {
    name: $('#workflow-name').value,
    procedure: $('#procedure').value,
    acceptance: $('#acceptance').value,
    maxRetries: Number($('#max-retries').value),
    retryDelaySeconds: Number($('#retry-delay').value),
    repeatSafe: $('#repeat-safe').checked,
  };
}

function renderWorkflows(items) {
  workflows = items || [];
  const key = JSON.stringify(workflows.map(item => [item.id, item.version]));

  if (workflowKey === key) {
    return;
  }

  workflowKey = key;
  const selected = $('#workflow').value;
  const empty = node('option', '새 업무 설정');
  empty.value = '';
  $('#workflow').replaceChildren(empty, ...workflows.map(item => {
    const option = node('option', `${item.name} · v${item.version}`);
    option.value = item.id;

    return option;
  }));
  $('#workflow').value = selected;
}

function renderQueue(queue) {
  const key = JSON.stringify(queue);

  if (queueKey === key) {
    return;
  }

  queueKey = key;
  $('#queue-status').textContent = queue.paused ? '일시정지' : '자동 처리 중';
  $('#queue-pause').disabled = queue.paused;
  $('#queue-continue').disabled = !queue.paused;
  $('#queue').replaceChildren(...queue.items.map((item, index) => {
    const row = node('div', '', 'queue-row');
    row.append(node('span', `${index + 1}. ${item.topic} · ${item.workflowName || '직접 설정'}`), button('보기', async () => {
      live = false;
      render(await json('/api/run?id=' + item.id));
    }), button('대기 취소', async () => {
      await json('/api/cancel', { id: item.id });
      await refresh();
    }));

    return row;
  }));

  if (!queue.items.length) {
    $('#queue').textContent = queue.activeId ? '현재 작업을 처리하고 있습니다. 추가 작업을 등록할 수 있습니다.' : '대기 중인 작업이 없습니다.';
  }
}

$('#workflow').onchange = () => {
  const saved = workflows.find(item => item.id === $('#workflow').value);
  $('#workflow-name').value = saved?.name || '';
  $('#procedure').value = saved?.procedure.join('\n') || '';
  $('#acceptance').value = saved?.acceptance.join('\n') || '';
  $('#max-retries').value = saved?.maxRetries ?? 2;
  $('#retry-delay').value = saved?.retryDelaySeconds ?? 3;
  $('#repeat-safe').checked = saved?.repeatSafe || false;
  requestId = crypto.randomUUID();
};

$('#workflow-save').onclick = handle(async () => {
  const saved = await json('/api/workflows', { ...workflowInput(), id: $('#workflow').value });
  renderWorkflows(await json('/api/workflows'));
  $('#workflow').value = saved.id;
});

$('#queue-pause').onclick = handle(async () => { await json('/api/queue', { paused: true }); await refresh(); });

$('#queue-continue').onclick = handle(async () => { await json('/api/queue', { paused: false }); await refresh(); });

for (const selector of ['#topic', '#procedure', '#acceptance', '#workflow-name', '#max-retries', '#retry-delay', '#repeat-safe', '#model', '#effort']) {
  $(selector).addEventListener('input', () => { requestId = crypto.randomUUID(); });
}

async function poll() {
  try {
    await refresh();
  } catch (error) {
    $('#error').textContent = error.message;
  } finally {
    setTimeout(poll, 1200);
  }
}

poll();
