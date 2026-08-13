import OpenAI from 'openai';
import Anthropic from '@anthropic-ai/sdk';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { Config, SpawnLike, getCLIAuthCommand, getCLIAuthHint } from '../config';
import { spawn } from 'child_process';

export interface ChatMessage {
    role: 'user' | 'assistant' | 'system';
    content: string;
}

export interface LLMResponse {
    content: string;
    usage?: {
        inputTokens: number;
        outputTokens: number;
    };
}

/**
 * Per-request options. The hosted server always passes a signal so a hung
 * provider cannot hold a request (and its token spend) open indefinitely; the
 * CLI omits it and keeps the previous unbounded behavior.
 */
export interface ChatOptions {
    signal?: AbortSignal;
}

export class LLMClient {
    private config: Config;
    private openaiClient?: OpenAI;
    private anthropicClient?: Anthropic;
    private googleClient?: GoogleGenerativeAI;

    constructor(config: Config) {
        this.config = config;
        this.initializeClient();
    }

    private initializeClient() {
        // Skip SDK initialization for CLI-based providers
        if (this.config.useCLI) return;

        switch (this.config.provider) {
            case 'openai':
                this.openaiClient = new OpenAI({ apiKey: this.config.apiKey });
                break;
            case 'anthropic':
                this.anthropicClient = new Anthropic({ apiKey: this.config.apiKey });
                break;
            case 'google':
                this.googleClient = new GoogleGenerativeAI(this.config.apiKey);
                break;
            case 'ollama':
            case 'lmstudio':
                // Ollama and LM Studio use OpenAI-compatible API
                this.openaiClient = new OpenAI({
                    apiKey: 'not-needed',  // Local providers don't require API key
                    baseURL: this.config.baseUrl,
                });
                break;
        }
    }

    /**
     * Send a chat request to the LLM
     */
    async chat(messages: ChatMessage[], options: ChatOptions = {}): Promise<LLMResponse> {
        // Use CLI-based providers
        if (this.config.useCLI) {
            return this.chatCLI(messages);
        }

        switch (this.config.provider) {
            case 'openai':
            case 'ollama':
            case 'lmstudio':
                return this.chatOpenAI(messages, options);
            case 'anthropic':
                return this.chatAnthropic(messages, options);
            case 'google':
                return this.chatGoogle(messages, options);
            default:
                throw new Error(`Unknown provider: ${this.config.provider}`);
        }
    }

    /**
     * Chat using CLI tools (gemini, claude, cursor)
     */
    private async chatCLI(messages: ChatMessage[]): Promise<LLMResponse> {
        // Combine messages into a single prompt
        const systemMessage = messages.find(m => m.role === 'system')?.content || '';
        const userMessages = messages.filter(m => m.role !== 'system');

        const prompt = userMessages.map(m =>
            `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content}`
        ).join('\n\n');

        const fullPrompt = systemMessage ? `${systemMessage}\n\n${prompt}` : prompt;

        // Execute appropriate CLI
        let result: string;
        switch (this.config.provider) {
            case 'gemini-cli':
                result = await this.execGeminiCLI(fullPrompt);
                break;
            case 'claude-code':
                result = await this.execClaudeCLI(fullPrompt);
                break;
            case 'cursor-cli':
                result = await this.execCursorCLI(fullPrompt);
                break;
            case 'codex':
                result = await this.execCodexCLI(fullPrompt);
                break;
            default:
                throw new Error(`Unknown CLI provider: ${this.config.provider}`);
        }

        return { content: result };
    }

    /**
     * Execute Gemini CLI: gemini prompt (via stdin)
     */
    private async execGeminiCLI(prompt: string): Promise<string> {
        return this.execCLIWithStdin('gemini', [], prompt, {
            authCommand: getCLIAuthCommand('gemini-cli'),
            authHint: getCLIAuthHint('gemini-cli'),
        });
    }

    /**
     * Execute Claude Code CLI: claude -p "prompt"
     */
    private async execClaudeCLI(prompt: string): Promise<string> {
        return this.execCLIWithStdin('claude', ['-p', prompt], '', {
            authCommand: getCLIAuthCommand('claude-code'),
            authHint: getCLIAuthHint('claude-code'),
        });
    }

    /**
     * Execute Cursor CLI: agent -p "prompt"
     */
    private async execCursorCLI(prompt: string): Promise<string> {
        const authOptions = {
            authCommand: getCLIAuthCommand('cursor-cli'),
            authHint: getCLIAuthHint('cursor-cli'),
        };

        try {
            return await this.execCLIWithStdin('agent', ['-p', prompt, '--output-format', 'text'], '', authOptions);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            const lower = message.toLowerCase();
            const hasFlag = lower.includes('output-format');
            const flagError = ['unknown', 'unrecognized', 'unexpected', 'invalid'].some((token) => lower.includes(token));

            if (hasFlag && flagError) {
                return this.execCLIWithStdin('agent', ['-p', prompt], '', authOptions);
            }

            throw error;
        }
    }

    /**
     * Execute Codex CLI
     */
    private async execCodexCLI(prompt: string): Promise<string> {
        // Use non-interactive mode and read prompt from stdin for reliable automation.
        return this.execCLIWithStdin('codex', ['exec', '-'], prompt, {
            authCommand: getCLIAuthCommand('codex'),
            authHint: getCLIAuthHint('codex'),
        });
    }

    /**
     * Helper to execute CLI command with stdin
     */
    private async execCLIWithStdin(
        command: string,
        args: string[],
        input: string,
        options?: { authCommand?: string[]; authHint?: string[] }
    ): Promise<string> {
        return new Promise((resolve, reject) => {
            // All three streams are always piped: the prompt is written to stdin
            // and both output streams are captured, so the adapter can select the
            // spawn overload that guarantees non-null streams.
            const spawnFn: SpawnLike = this.config.spawner
                ?? ((cmd, cmdArgs) => spawn(cmd, cmdArgs, { stdio: ['pipe', 'pipe', 'pipe'] }));
            const proc = spawnFn(command, args, {
                stdio: ['pipe', 'pipe', 'pipe'],
            });

            let stdout = '';
            let stderr = '';

            proc.stdout.on('data', (data: Buffer | string) => { stdout += data.toString(); });
            proc.stderr.on('data', (data: Buffer | string) => { stderr += data.toString(); });

            proc.on('close', (code: number | null) => {
                if (code === 0) {
                    resolve(stdout.trim());
                } else {
                    const errorOutput = (stderr || stdout || '').trim();
                    const authHint = this.buildAuthHint(errorOutput, options?.authCommand, options?.authHint);
                    reject(new Error(`${command} failed (code ${code}): ${errorOutput}${authHint}`));
                }
            });

            proc.on('error', (err: Error) => {
                reject(new Error(`Failed to run ${command}: ${err.message}`));
            });

            if (input) {
                proc.stdin.write(input);
            }
            proc.stdin.end();
        });
    }

    private buildAuthHint(output: string, authCommand?: string[], authHint?: string[]): string {
        const hasCommand = !!authCommand?.length;
        const hasHint = !!authHint?.length;
        if (!hasCommand && !hasHint) return '';

        const lower = output.toLowerCase();
        const authPatterns = ['auth', 'login', 'unauthorized', 'not logged', 'credential', 'api key', 'forbidden'];
        if (!authPatterns.some((pattern) => lower.includes(pattern))) {
            return '';
        }

        const lines: string[] = [];
        if (hasCommand) {
            lines.push(`Try authenticating first: ${authCommand?.join(' ')}`);
        }
        if (hasHint) {
            lines.push(...(authHint || []));
        }
        return `\n${lines.join('\n')}`;
    }

    private async chatOpenAI(messages: ChatMessage[], options: ChatOptions = {}): Promise<LLMResponse> {
        if (!this.openaiClient) throw new Error('OpenAI client not initialized');

        const response = await this.openaiClient.chat.completions.create({
            model: this.config.model,
            messages: messages.map(m => ({
                role: m.role,
                content: m.content,
            })),
            temperature: this.config.temperature,
            max_tokens: this.config.maxTokens,
        }, { signal: options.signal });

        return {
            content: response.choices[0]?.message?.content || '',
            usage: response.usage ? {
                inputTokens: response.usage.prompt_tokens,
                outputTokens: response.usage.completion_tokens,
            } : undefined,
        };
    }

    private async chatAnthropic(messages: ChatMessage[], options: ChatOptions = {}): Promise<LLMResponse> {
        if (!this.anthropicClient) throw new Error('Anthropic client not initialized');

        // Extract system message if present
        const systemMessage = messages.find(m => m.role === 'system')?.content;
        const chatMessages = messages.filter(m => m.role !== 'system');

        const response = await this.anthropicClient.messages.create({
            model: this.config.model,
            max_tokens: this.config.maxTokens || 4096,
            system: systemMessage,
            messages: chatMessages.map(m => ({
                role: m.role as 'user' | 'assistant',
                content: m.content,
            })),
            temperature: this.config.temperature,
        }, { signal: options.signal });

        const textContent = response.content[0].type === 'text' ? response.content[0].text : '';

        return {
            content: textContent,
            usage: {
                inputTokens: response.usage.input_tokens,
                outputTokens: response.usage.output_tokens,
            },
        };
    }

    private async chatGoogle(messages: ChatMessage[], options: ChatOptions = {}): Promise<LLMResponse> {
        if (!this.googleClient) throw new Error('Google client not initialized');

        const model = this.googleClient.getGenerativeModel({ model: this.config.model });
        // Google's SDK takes the abort signal through its request options rather
        // than as a second positional argument like the other providers.
        const requestOptions = options.signal ? { signal: options.signal } : undefined;

        // Convert messages to Google format
        const systemMessage = messages.find(m => m.role === 'system')?.content;
        const chatMessages = messages.filter(m => m.role !== 'system');

        const prompt = chatMessages.map(m =>
            `${m.role === 'user' ? 'User' : 'Model'}: ${m.content}`
        ).join('\n\n');

        const fullPrompt = systemMessage ? `${systemMessage}\n\n${prompt}` : prompt;

        const result = await model.generateContent(fullPrompt, requestOptions);
        const response = result.response;

        return {
            content: response.text(),
            usage: response.usageMetadata ? {
                inputTokens: response.usageMetadata.promptTokenCount,
                outputTokens: response.usageMetadata.candidatesTokenCount,
            } : undefined,
        };
    }

    /**
     * Stream a chat response (simplified for now, falls back to non-streaming for CLI)
     */
    async *streamChat(messages: ChatMessage[]): AsyncGenerator<string, void, unknown> {
        if (this.config.useCLI) {
            // CLI tools don't support streaming easily, so we await full response
            const response = await this.chatCLI(messages);
            yield response.content;
            return;
        }

        switch (this.config.provider) {
            case 'openai':
            case 'ollama':
            case 'lmstudio':
                yield* this.streamOpenAI(messages);
                break;
            case 'anthropic':
                yield* this.streamAnthropic(messages);
                break;
            case 'google':
                // Fallback to non-streaming for Google (simplification)
                const response = await this.chatGoogle(messages);
                yield response.content;
                break;
        }
    }

    private async *streamOpenAI(messages: ChatMessage[]): AsyncGenerator<string, void, unknown> {
        if (!this.openaiClient) return;

        const stream = await this.openaiClient.chat.completions.create({
            model: this.config.model,
            messages: messages.map(m => ({
                role: m.role,
                content: m.content,
            })),
            temperature: this.config.temperature,
            max_tokens: this.config.maxTokens,
            stream: true,
        });

        for await (const chunk of stream) {
            const content = chunk.choices[0]?.delta?.content || '';
            if (content) yield content;
        }
    }

    private async *streamAnthropic(messages: ChatMessage[]): AsyncGenerator<string, void, unknown> {
        if (!this.anthropicClient) return;

        const systemMessage = messages.find(m => m.role === 'system')?.content;
        const chatMessages = messages.filter(m => m.role !== 'system');

        const stream = await this.anthropicClient.messages.create({
            model: this.config.model,
            max_tokens: this.config.maxTokens || 4096,
            system: systemMessage,
            messages: chatMessages.map(m => ({
                role: m.role as 'user' | 'assistant',
                content: m.content,
            })),
            temperature: this.config.temperature,
            stream: true,
        });

        for await (const event of stream) {
            if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
                yield event.delta.text;
            }
        }
    }
}
