import OpenAI from 'openai';
import Anthropic from '@anthropic-ai/sdk';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { Config, SpawnLike, explicitCLIModel, explicitEffort, getCLIAuthCommand, getCLIAuthHint, harnessEnv, modelCacheIdentity } from '../config';
import { spawn } from 'child_process';
import { harnessProcessEnv, harnessWorkdir } from '../harness/path';
import { piBackendViolation, piDefaultProviderSelector, type PiAuthCheck } from '../harness/pi';
import { diagnoseHarnessFailure, harnessCommand, type HarnessId } from '../harness/registry';
import { resolveDefaultModel } from '../harness/models';

export { harnessWorkdir } from '../harness/path';
export { piBackendViolation, piDefaultProviderSelector, type PiAuthCheck } from '../harness/pi';

interface HarnessResult {
    code: number | null;
    stdout: string;
    stderr: string;
}

interface HarnessRunOptions {
    harness: HarnessId;
    authCommand?: string[];
    authHint?: string[];
}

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

    get cacheIdentity(): string {
        return modelCacheIdentity(this.config);
    }
    private openaiClient?: OpenAI;
    private anthropicClient?: Anthropic;
    private googleClient?: GoogleGenerativeAI;
    /** The model API and local providers send; filled from the provider's list when none is configured. */
    private model: string;

    constructor(config: Config) {
        this.config = config;
        this.model = config.model;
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
        await this.ensureModel();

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
     * Chat through the user's own installed harness (claude, codex, cursor
     * agent, agy, pi). DiffStudy never reads or replays a harness's login;
     * it runs the unmodified binary headlessly, read-only, with the prompt on
     * stdin, which is the integration each provider's terms allow.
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
            case 'claude-code':
                result = await this.execClaudeCLI(fullPrompt);
                break;
            case 'cursor-cli':
                result = await this.execCursorCLI(fullPrompt);
                break;
            case 'codex':
                result = await this.execCodexCLI(fullPrompt);
                break;
            case 'antigravity':
                result = await this.execAntigravityCLI(fullPrompt);
                break;
            case 'pi':
                result = await this.execPiCLI(fullPrompt);
                break;
            default:
                throw new Error(`Unknown CLI provider: ${this.config.provider}`);
        }

        return { content: result };
    }

    /**
     * Execute Claude Code headless: claude -p, limited to read-only tools.
     */
    private async execClaudeCLI(prompt: string): Promise<string> {
        const args = ['-p', '--tools', 'Read,Glob,Grep', '--no-session-persistence', ...this.modelArgs('--model'), ...this.effortArgs('--effort')];
        return this.execCLIWithStdin(harnessCommand('claude-code'), args, prompt, {
            harness: 'claude-code',
            authCommand: getCLIAuthCommand('claude-code'),
            authHint: getCLIAuthHint('claude-code'),
        });
    }

    /**
     * Execute Cursor CLI headless: agent -p in read-only ask mode.
     */
    private async execCursorCLI(prompt: string): Promise<string> {
        const authOptions: HarnessRunOptions = {
            harness: 'cursor-cli',
            authCommand: getCLIAuthCommand('cursor-cli'),
            authHint: getCLIAuthHint('cursor-cli'),
        };
        // `--trust` only covers the empty harness workdir; headless runs
        // otherwise stop at the workspace trust prompt.
        const args = ['-p', '--trust', '--mode', 'ask', ...this.modelArgs('--model')];
        const command = harnessCommand('cursor-cli');

        try {
            return await this.execCLIWithStdin(command, [...args, '--output-format', 'text'], prompt, authOptions);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            const lower = message.toLowerCase();
            const hasFlag = lower.includes('output-format');
            const flagError = ['unknown', 'unrecognized', 'unexpected', 'invalid'].some((token) => lower.includes(token));

            if (hasFlag && flagError) {
                return this.execCLIWithStdin(command, args, prompt, authOptions);
            }

            throw error;
        }
    }

    /**
     * Execute Codex CLI headless: codex exec in the read-only sandbox.
     */
    private async execCodexCLI(prompt: string): Promise<string> {
        return this.execCLIWithStdin(
            harnessCommand('codex'),
            [
                'exec', '--sandbox', 'read-only', '--skip-git-repo-check', '--ephemeral',
                ...this.modelArgs('--model'),
                ...this.effortArgs('-c').map((arg) => (arg === '-c' ? arg : `model_reasoning_effort="${arg}"`)),
                '-',
            ],
            prompt,
            {
                harness: 'codex',
                authCommand: getCLIAuthCommand('codex'),
                authHint: getCLIAuthHint('codex'),
            },
        );
    }

    /**
     * Execute the Antigravity CLI headless (agy reads the prompt from stdin).
     * Slash commands are disabled so diff text can never expand into one.
     */
    private async execAntigravityCLI(prompt: string): Promise<string> {
        const args = ['--disable-slash-commands', '--output-format', 'text', ...this.modelArgs('--model'), ...this.effortArgs('--effort')];
        return this.execCLIWithStdin(harnessCommand('antigravity'), args, prompt, {
            harness: 'antigravity',
            authCommand: getCLIAuthCommand('antigravity'),
            authHint: getCLIAuthHint('antigravity'),
        });
    }

    /**
     * Execute Pi headless: pi -p with read-only tools, no session, no MCP, and
     * project-local files ignored. Pi signs in to other providers itself, so
     * the backend it will use is checked first (see `piBackendViolation`).
     */
    private async execPiCLI(prompt: string): Promise<string> {
        const authOptions: HarnessRunOptions = {
            harness: 'pi',
            authCommand: getCLIAuthCommand('pi'),
            authHint: getCLIAuthHint('pi'),
        };
        const model = explicitCLIModel(this.config);
        const env = harnessEnv();
        const command = harnessCommand('pi');

        const selector = model ? ['--model', model] : piDefaultProviderSelector(env);
        if (!selector) {
            throw new Error(
                'pi has no default model, so DiffStudy cannot confirm which account it would use. ' +
                'Pick one in pi with /model, or set DIFFSTUDY_MODEL=<provider>/<model>.',
            );
        }

        const check = await this.runHarness(command, ['auth', 'check', ...selector, '--json', '--no-refresh'], '');
        let status: PiAuthCheck;
        try {
            status = JSON.parse(check.stdout.trim()) as PiAuthCheck;
        } catch {
            throw new Error(`pi auth check failed (code ${check.code}): ${(check.stderr || check.stdout).trim()}`);
        }

        if (status.status !== 'ready') {
            const hint = [`Try authenticating first: ${authOptions.authCommand?.join(' ')}`, ...(authOptions.authHint || [])];
            throw new Error(`pi is not signed in to '${status.provider}' (${status.reason ?? status.status}).\n${hint.join('\n')}`);
        }

        const violation = piBackendViolation(status, env);
        if (violation) throw new Error(violation);

        const args = ['-p', '--no-session', '--no-approve', '--no-mcp', '--tools', 'read,grep,find,ls'];
        if (model) args.push('--model', model);
        args.push(...this.effortArgs('--thinking'));
        return this.execCLIWithStdin(command, args, prompt, authOptions);
    }

    /** `[flag, model]` when a model was chosen; nothing leaves the CLI on its own default. */
    private modelArgs(flag: string): string[] {
        const model = explicitCLIModel(this.config);
        return model ? [flag, model] : [];
    }

    private effortArgs(flag: string): string[] {
        const effort = explicitEffort(this.config);
        return effort ? [flag, effort] : [];
    }

    /**
     * Run a harness subprocess in the scratch workdir and collect its output.
     */
    private runHarness(command: string, args: string[], input: string): Promise<HarnessResult> {
        return new Promise((resolve, reject) => {
            // All three streams are always piped: the prompt is written to stdin
            // and both output streams are captured, so the adapter can select the
            // spawn overload that guarantees non-null streams.
            const spawnFn: SpawnLike = this.config.spawner
                ?? ((cmd, cmdArgs) => spawn(cmd, cmdArgs, { stdio: ['pipe', 'pipe', 'pipe'] }));
            const proc = spawnFn(command, args, {
                stdio: ['pipe', 'pipe', 'pipe'],
                cwd: harnessWorkdir(),
                env: harnessProcessEnv(),
            });

            let stdout = '';
            let stderr = '';

            proc.stdout.on('data', (data: Buffer | string) => { stdout += data.toString(); });
            proc.stderr.on('data', (data: Buffer | string) => { stderr += data.toString(); });

            proc.on('close', (code: number | null) => resolve({ code, stdout, stderr }));

            proc.on('error', (err: Error) => {
                reject(new Error(`Failed to run ${command}: ${err.message}`));
            });

            if (input) {
                proc.stdin.write(input);
            }
            proc.stdin.end();
        });
    }

    /**
     * Helper to execute CLI command with stdin
     */
    private async execCLIWithStdin(
        command: string,
        args: string[],
        input: string,
        options: HarnessRunOptions,
    ): Promise<string> {
        let result: HarnessResult;
        try {
            result = await this.runHarness(command, args, input);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            throw new Error(`${message}${await this.diagnose(options.harness, message, false)}`);
        }
        if (result.code === 0) {
            return result.stdout.trim();
        }
        const errorOutput = (result.stderr || result.stdout || '').trim();
        const authHint = this.buildAuthHint(errorOutput, options.authCommand, options.authHint);
        const diagnosis = await this.diagnose(options.harness, errorOutput, authHint !== '');
        throw new Error(`${command} failed (code ${result.code}): ${errorOutput}${authHint}${diagnosis}`);
    }

    /** Re-check the harness after a failed run and explain what is wrong, if anything. */
    private async diagnose(harness: HarnessId, errorOutput: string, hintShown: boolean): Promise<string> {
        try {
            const diagnosis = await diagnoseHarnessFailure(harness, errorOutput, {
                deps: { spawner: this.config.spawner },
                skipSignIn: hintShown,
            });
            return diagnosis ? `\n${diagnosis}` : '';
        } catch {
            return '';
        }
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

    private async ensureModel(): Promise<void> {
        if (!this.model) this.model = await resolveDefaultModel(this.config);
    }

    /**
     * OpenAI's reasoning models (o-series, GPT-5 and later) reject `temperature`
     * and `max_tokens`; they take `max_completion_tokens` instead.
     */
    private openAIOptions(): { temperature?: number; max_tokens?: number; max_completion_tokens?: number } {
        if (this.config.provider === 'openai' && /^(o\d|gpt-([5-9]|\d{2,}))/i.test(this.model)) {
            return { max_completion_tokens: this.config.maxTokens };
        }
        return { temperature: this.config.temperature, max_tokens: this.config.maxTokens };
    }

    private async chatOpenAI(messages: ChatMessage[], options: ChatOptions = {}): Promise<LLMResponse> {
        if (!this.openaiClient) throw new Error('OpenAI client not initialized');

        const response = await this.openaiClient.chat.completions.create({
            model: this.model,
            messages: messages.map(m => ({
                role: m.role,
                content: m.content,
            })),
            ...this.openAIOptions(),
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
            model: this.model,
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

        const model = this.googleClient.getGenerativeModel({ model: this.model });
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
        await this.ensureModel();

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
            model: this.model,
            messages: messages.map(m => ({
                role: m.role,
                content: m.content,
            })),
            ...this.openAIOptions(),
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
            model: this.model,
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
