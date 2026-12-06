import { effectiveModel, type Config } from '../config';
import type { LLMResponse } from './client';

/** Where a result came from: shown under every answer from DiffStudy's own model. */
export interface Provenance {
    provider: string;
    model: string;
    durationMs?: number;
    cached: boolean;
    usage?: LLMResponse['usage'];
}

export function provenanceFrom(
    config: Pick<Config, 'provider' | 'model' | 'apiKey' | 'baseUrl'>,
    result: { cached?: boolean; usage?: LLMResponse['usage'] },
    durationMs?: number,
): Provenance {
    return {
        provider: config.provider,
        model: effectiveModel(config),
        durationMs: result.cached ? undefined : durationMs,
        cached: Boolean(result.cached),
        usage: result.cached ? undefined : result.usage,
    };
}

function formatTokens(count: number): string {
    return count >= 1000 ? `${(count / 1000).toFixed(1)}k` : String(count);
}

function formatDuration(ms: number): string {
    if (ms < 1000) return `${ms}ms`;
    const seconds = Math.round(ms / 1000);
    return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

/** `codex/codex · 41s · 12.3k in / 3.1k out` or `anthropic/claude-sonnet · cached`. */
export function formatProvenance(provenance: Provenance): string {
    const parts = [provenance.model ? `${provenance.provider}/${provenance.model}` : provenance.provider];
    if (provenance.cached) {
        parts.push('cached');
    } else if (provenance.durationMs !== undefined) {
        parts.push(formatDuration(provenance.durationMs));
    }
    if (provenance.usage) {
        parts.push(`${formatTokens(provenance.usage.inputTokens)} in / ${formatTokens(provenance.usage.outputTokens)} out`);
    }
    return parts.join(' · ');
}
