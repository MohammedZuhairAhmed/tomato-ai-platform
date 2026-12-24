/** A chat message from start to finish: pinning, the restart after a revoked prompt, and events. */
import type { Conversation, ConversationStore } from './conversations.ts';
import { customerMessage, GatewayError } from './gateway.ts';
import { runTurn, type TurnDeps, type TurnEvent, type TurnResult } from './turn.ts';

/** Older exchanges are forgotten, so one long chat cannot grow without limit. Whole ones, because a tool result without its call is refused by the providers. */
const HISTORY_EXCHANGES = 10;

export type ChatEvent =
  | { type: 'start'; conversation_id: string }
  | TurnEvent
  | { type: 'restart'; conversation_id: string; message: string }
  | { type: 'done'; provider: string | null; prompt_version: number | null; fallback: boolean; trace_id: string; trace_url: string }
  | { type: 'error'; code: string; message: string; retry_after_s: number | null; trace_id?: string | undefined };

export async function handleMessage(
  deps: TurnDeps,
  store: ConversationStore,
  first: Conversation,
  message: string,
  emit: (e: ChatEvent) => void,
  signal: AbortSignal,
): Promise<void> {
  let conversation = first;
  conversation.busy = true;
  emit({ type: 'start', conversation_id: conversation.id });

  const answer = async (): Promise<void> => {
    const turn = await turnFor(deps, conversation, message, emit, signal);
    conversation.exchanges = [...conversation.exchanges, [{ role: 'user' as const, content: message }, ...turn.messages]].slice(-HISTORY_EXCHANGES);
    // Pin: every later turn asks for exactly this version, even if another one is promoted.
    conversation.promptVersion = turn.servedBy.promptVersion;
    const { provider, promptVersion, fallback, traceId } = turn.servedBy;
    emit({ type: 'done', provider, prompt_version: promptVersion, fallback, trace_id: traceId, trace_url: `${deps.config.adminUrl}/t/${traceId}` });
  };

  try {
    try {
      await answer();
    } catch (e) {
      if (!(e instanceof GatewayError) || e.code !== 'prompt_version_revoked' || conversation.promptVersion === null) throw e;
      // The version this chat was built on has been withdrawn. Its earlier answers may be wrong, so
      // the chat starts again without them, on the live version, with the customer's last message.
      store.delete(conversation.id);
      conversation = store.create();
      conversation.busy = true;
      emit({
        type: 'restart',
        conversation_id: conversation.id,
        message: 'Our refund rules were updated, so this chat starts again on the current rules. Earlier answers no longer count.',
      });
      await answer();
    }
  } catch (e) {
    if (signal.aborted) return;
    // runTurn has logged the reason under this id, so that a customer can quote it.
    const trace_id = (e as { traceId?: string }).traceId;
    if (e instanceof GatewayError) {
      emit({ type: 'error', code: e.code, message: customerMessage(e), retry_after_s: e.retryAfterS, trace_id });
    } else {
      emit({ type: 'error', code: 'internal_error', message: 'Something went wrong. Please try again.', retry_after_s: null, trace_id });
    }
  } finally {
    conversation.busy = false;
  }
}

function turnFor(deps: TurnDeps, c: Conversation, message: string, emit: (e: ChatEvent) => void, signal: AbortSignal): Promise<TurnResult> {
  const messages = [...c.exchanges.flat(), { role: 'user' as const, content: message }];
  return runTurn(deps, { messages, promptVersion: c.promptVersion, conversationId: c.id }, emit, signal);
}
