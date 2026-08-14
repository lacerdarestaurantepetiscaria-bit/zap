import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { env } from '../../config/env.js';
import { logger } from '../../core/logger.js';
import { TOOLS, type ToolDefinition } from './tools.js';

export interface ProviderToolCall {
  id: string;
  name: string;
  arguments: unknown;
}

export interface ProviderTurn {
  text: string;
  toolCalls: ProviderToolCall[];
  /** True when the model finished and is not waiting on tool results. */
  done: boolean;
  refused?: boolean;
}

export interface ProviderMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface RunOptions {
  system: string;
  history: ProviderMessage[];
  userMessage: string;
}

export interface AiProvider {
  readonly name: 'anthropic' | 'openai' | 'demo';
  readonly model: string;
  /** Starts a turn. Returns text and/or tool calls. */
  start(opts: RunOptions): Promise<ProviderTurn>;
  /** Continues after tool results are known. */
  continueWithToolResults(
    results: { id: string; name: string; output: unknown }[],
  ): Promise<ProviderTurn>;
}

/* ------------------------------------------------------------------ anthropic */

class AnthropicProvider implements AiProvider {
  readonly name = 'anthropic' as const;
  readonly model = env.ANTHROPIC_MODEL;
  private client: Anthropic;
  private messages: Anthropic.MessageParam[] = [];
  private system = '';

  constructor() {
    this.client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  }

  private tools(): Anthropic.Tool[] {
    return TOOLS.map((t: ToolDefinition) => ({
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema as Anthropic.Tool.InputSchema,
    }));
  }

  private async send(): Promise<ProviderTurn> {
    const response = await this.client.messages.create({
      model: this.model,
      max_tokens: 8192,
      system: this.system,
      // Adaptive thinking at low effort: fast enough for chat, and it avoids the
      // disabled-thinking failure mode where a tool call can be emitted as plain
      // text and silently never run.
      thinking: { type: 'adaptive' },
      output_config: { effort: 'low' },
      tools: this.tools(),
      messages: this.messages,
    });

    // Safety classifiers can decline with HTTP 200; content may be empty.
    if (response.stop_reason === 'refusal') {
      logger.warn({ model: this.model }, 'resposta recusada pelo provedor de IA');
      return { text: '', toolCalls: [], done: true, refused: true };
    }

    this.messages.push({ role: 'assistant', content: response.content });

    let text = '';
    const toolCalls: ProviderToolCall[] = [];
    for (const block of response.content) {
      if (block.type === 'text') text += block.text;
      else if (block.type === 'tool_use') {
        toolCalls.push({ id: block.id, name: block.name, arguments: block.input });
      }
    }

    return { text: text.trim(), toolCalls, done: response.stop_reason !== 'tool_use' };
  }

  async start(opts: RunOptions): Promise<ProviderTurn> {
    this.system = opts.system;
    this.messages = [
      ...opts.history.map((m) => ({ role: m.role, content: m.content }) as Anthropic.MessageParam),
      { role: 'user', content: opts.userMessage },
    ];
    return this.send();
  }

  async continueWithToolResults(
    results: { id: string; name: string; output: unknown }[],
  ): Promise<ProviderTurn> {
    // All tool_result blocks must go back in a single user message.
    this.messages.push({
      role: 'user',
      content: results.map((r) => ({
        type: 'tool_result' as const,
        tool_use_id: r.id,
        content: JSON.stringify(r.output),
      })),
    });
    return this.send();
  }
}

/* --------------------------------------------------------------------- openai */

class OpenAiProvider implements AiProvider {
  readonly name = 'openai' as const;
  readonly model = env.OPENAI_MODEL;
  private client: OpenAI;
  private messages: OpenAI.Chat.ChatCompletionMessageParam[] = [];

  constructor() {
    this.client = new OpenAI({ apiKey: env.OPENAI_API_KEY });
  }

  private tools(): OpenAI.Chat.ChatCompletionTool[] {
    return TOOLS.map((t) => ({
      type: 'function' as const,
      function: { name: t.name, description: t.description, parameters: t.inputSchema as any },
    }));
  }

  private async send(): Promise<ProviderTurn> {
    const completion = await this.client.chat.completions.create({
      model: this.model,
      messages: this.messages,
      tools: this.tools(),
      tool_choice: 'auto',
    });

    const choice = completion.choices[0];
    const message = choice.message;
    this.messages.push(message);

    const toolCalls: ProviderToolCall[] = (message.tool_calls ?? []).map((c: any) => ({
      id: c.id,
      name: c.function.name,
      arguments: safeJson(c.function.arguments),
    }));

    return {
      text: (message.content ?? '').trim(),
      toolCalls,
      done: choice.finish_reason !== 'tool_calls',
    };
  }

  async start(opts: RunOptions): Promise<ProviderTurn> {
    this.messages = [
      { role: 'system', content: opts.system },
      ...opts.history.map((m) => ({ role: m.role, content: m.content }) as OpenAI.Chat.ChatCompletionMessageParam),
      { role: 'user', content: opts.userMessage },
    ];
    return this.send();
  }

  async continueWithToolResults(
    results: { id: string; name: string; output: unknown }[],
  ): Promise<ProviderTurn> {
    for (const r of results) {
      this.messages.push({ role: 'tool', tool_call_id: r.id, content: JSON.stringify(r.output) });
    }
    return this.send();
  }
}

function safeJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return {};
  }
}

/* ------------------------------------------------------------------ selection */

export function resolveProviderName(): 'anthropic' | 'openai' | 'demo' {
  if (env.AI_PROVIDER === 'anthropic') return env.ANTHROPIC_API_KEY ? 'anthropic' : 'demo';
  if (env.AI_PROVIDER === 'openai') return env.OPENAI_API_KEY ? 'openai' : 'demo';
  if (env.AI_PROVIDER === 'demo') return 'demo';
  // auto
  if (env.ANTHROPIC_API_KEY) return 'anthropic';
  if (env.OPENAI_API_KEY) return 'openai';
  return 'demo';
}

/** Returns null when running in DEMO mode — the caller uses the scripted agent. */
export function createProvider(): AiProvider | null {
  const name = resolveProviderName();
  if (name === 'anthropic') return new AnthropicProvider();
  if (name === 'openai') return new OpenAiProvider();
  return null;
}
