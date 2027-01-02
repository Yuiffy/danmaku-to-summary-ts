import type { QuestionToolName } from './QuestionTools';

export interface AgentToolCall { id: string; type: 'function'; function: { name: string; arguments: string } }
export interface AgentMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: AgentToolCall[];
  tool_call_id?: string;
}
export interface AgentCompletionRequest {
  messages: AgentMessage[];
  toolChoice: 'required' | 'auto' | 'none';
  /** The live-only audience tool is bound to one question and one Beijing date. */
  debutDate?: string;
  phase?: 'plan' | 'review';
}
export type AgentComplete = (request: AgentCompletionRequest, signal: AbortSignal) => Promise<Omit<AgentMessage, 'role'>>;
export interface QuestionAgentStep {
  turn: number;
  phase: 'model' | QuestionToolName;
  elapsedMs: number;
  status: 'ok' | 'failed';
  decision?: 'answer' | 'search' | 'context' | 'insufficient' | 'tool' | 'invalid';
  rankedCount?: number;
  contextFallback?: boolean;
  readFallback?: boolean;
  validationIssue?: string;
  toolIssue?: 'invalid_arguments' | 'unavailable';
  browse?: { total: number; returned: number; cues: number; unfinished: number; nextOffset: number | null };
  search?: { returned: number; limited: boolean; titleScoped?: boolean };
}
export type QuestionAgentObserver = (step: QuestionAgentStep) => void;

export type QuestionAgentReporter = (turn: number, phase: QuestionAgentStep['phase'], started: number,
  status: QuestionAgentStep['status'], detail?: Omit<QuestionAgentStep, 'turn' | 'phase' | 'elapsedMs' | 'status'>) => void;
