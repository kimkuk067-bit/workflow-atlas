import { EventEmitter } from 'node:events';

export class FakeCodex extends EventEmitter {
  constructor(options = {}) {
    super();
    this.options = options;
    this.calls = [];
    this.responses = [];
    this.threads = new Map();
    this.turns = [];
    this.counts = { manager: 0, worker: 0, reviewer: 0 };
    this.accountReads = 0;
  }

  async start() {}

  async request(method, params) {
    this.calls.push({ method, params });

    switch (method) {
      case 'account/read':
        this.accountReads++;

        if (this.accountReads <= (this.options.connectionFailures || 0)) {
          throw new Error('temporary connection failure');
        }

        return { account: { type: this.options.auth || 'chatgpt' } };

      case 'model/list':
        return { data: [{ model: 'fixture', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'medium' }] }], nextCursor: null };

      case 'thread/start': {
        const role = params.developerInstructions.includes('총괄 역할') ? 'manager' : params.developerInstructions.includes('실행 역할') ? 'worker' : 'reviewer';
        const thread = { id: 'thread-' + (this.threads.size + 1), role, turns: [] };
        this.threads.set(thread.id, thread);

        return { thread, sandbox: params.sandbox };
      }

      case 'thread/resume':
      case 'thread/read': {
        const thread = this.threads.get(params.threadId);

        if (!thread) {
          throw new Error('thread not found');
        }

        return { thread };
      }

      case 'turn/start': {
        const thread = this.threads.get(params.threadId);
        const turn = { id: 'turn-' + (this.turns.length + 1), role: thread.role, status: 'inProgress', items: [], threadId: thread.id, input: params.input[0].text };
        this.turns.push(turn);
        thread.turns.push(turn);
        this.counts[turn.role]++;
        setImmediate(() => {
          this.notify('turn/started', turn, { turn });

          if (this.options.approval && turn.role === 'worker') {
            this.emit('request', { id: 99, method: 'item/commandExecution/requestApproval', params: { threadId: thread.id, turnId: turn.id, itemId: 'command', command: 'echo fixture' } });
          } else if (this.options.holdRole !== turn.role) {
            this.finish(turn);
          }
        });

        return { turn };
      }

      case 'turn/interrupt': {
        const turn = this.turns.find(item => item.id === params.turnId);
        turn.status = 'interrupted';
        this.notify('turn/completed', turn, { turn });

        return {};
      }

      default:
        throw new Error('Unexpected fixture request: ' + method);
    }
  }

  notify(method, turn, extra) {
    this.emit('notification', { method, params: { threadId: turn.threadId, turnId: turn.id, ...extra } });
  }

  finish(turn = this.turns.at(-1)) {
    const shouldFail = this.counts[turn.role] <= (this.options.failures?.[turn.role] || 0);

    if (this.options.effects && turn.role === 'worker') {
      this.notify('item/started', turn, { item: { id: 'tool', type: 'mcpToolCall', tool: 'upload-fixture' } });
    }

    if (shouldFail) {
      turn.status = 'failed';
      turn.error = { message: 'temporary fixture failure' };
      this.notify('turn/completed', turn, { turn });

      return;
    }

    const match = turn.input.match(/필수 완료 조건:\n([^\n]*)/);
    const conditions = match ? JSON.parse(match[1]) : [];
    const rejected = this.options.rejectReview || (this.options.rejectFirstReview && this.counts.reviewer === 1);

    const results = {
      manager: { summary: 'plan', steps: ['write'], acceptance: ['expected file'] },
      worker: { summary: 'work', files: ['result.txt'], evidence: ['written'] },
      reviewer: { summary: 'check', passed: !rejected, checks: ['read file'], issues: rejected ? ['incorrect content'] : [],
        criteria: this.options.omitCriteria ? [] : conditions.map(condition => ({ condition, passed: !rejected, evidence: 'actual fixture evidence' })) },
    };


    turn.items = [{ type: 'agentMessage', text: JSON.stringify(results[turn.role]) }];
    turn.status = 'completed';
    this.notify('item/completed', turn, { item: turn.items[0] });
    this.notify('turn/completed', turn, { turn });
  }

  respond(id, result) {
    this.responses.push({ id, result });

    if (this.options.approval && result.decision === 'accept') {
      setImmediate(() => this.finish());
    }
  }

  rejectRequest() {}

  close() {}
}
