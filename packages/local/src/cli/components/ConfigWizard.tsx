import React, { useState, useEffect } from 'react';
import { Box, Text, useInput, useApp } from 'ink';
import {
    loadConfig,
    getCLIAuthCommand,
    getCLIAuthHint,
    saveProviderSelection,
    shellOverrides,
    formatShellOverrides,
    LLMProvider,
} from '@diffstudy/shared/config';
import {
    describeAuth,
    getHarnessSnapshots,
    isHarnessId,
    probeHarness,
    readHarnessCache,
    writeHarnessCache,
    type HarnessSnapshot,
} from '@diffstudy/shared/harness/registry';
import { spawn } from 'child_process';
import { getConfigFilePath } from '@diffstudy/shared/config';

interface ProviderInfo {
    id: LLMProvider;
    name: string;
    type: 'cli' | 'api' | 'local';
    description: string;
    authCommand?: string[];
    authHint?: string[];
    envKey?: string;
    installed?: boolean;
    configured?: boolean;
    baseUrl?: string;  // For local providers
    harness?: HarnessSnapshot;  // For CLI providers
}

/** "0.172.0 · signed in (ChatGPT)" for a CLI provider row. */
function harnessSummary(provider: ProviderInfo): string {
    const snapshot = provider.harness;
    if (!snapshot) return provider.installed ? 'Installed' : 'Not installed';
    if (!snapshot.installed) return 'Not installed';
    return [snapshot.version, describeAuth(snapshot)].filter(Boolean).join(' · ');
}

function harnessColor(provider: ProviderInfo): string {
    const status = provider.harness?.status;
    if (!provider.installed) return 'gray';
    return status === 'ready' ? 'green' : status === 'warning' ? 'yellow' : 'red';
}

const PROVIDERS: ProviderInfo[] = [
    // Local LLM providers (free & private)
    {
        id: 'ollama',
        name: 'Ollama',
        type: 'local',
        description: 'Run AI Models locally',
        baseUrl: 'http://localhost:11434',
    },
    {
        id: 'lmstudio',
        name: 'LM Studio',
        type: 'local',
        description: 'Run AI Models locally',
        baseUrl: 'http://localhost:1234',
    },
    // CLI-based providers
    {
        id: 'claude-code',
        name: 'Claude Code',
        type: 'cli',
        description: 'Use your Anthropic subscription',
        authCommand: getCLIAuthCommand('claude-code'),
        authHint: getCLIAuthHint('claude-code'),
    },
    {
        id: 'codex',
        name: 'OpenAI Codex CLI',
        type: 'cli',
        description: 'Use your OpenAI subscription',
        authCommand: getCLIAuthCommand('codex'),
        authHint: getCLIAuthHint('codex'),
    },
    {
        id: 'cursor-cli',
        name: 'Cursor',
        type: 'cli',
        description: 'Use your Cursor subscription',
        authCommand: getCLIAuthCommand('cursor-cli'),
        authHint: getCLIAuthHint('cursor-cli'),
    },
    {
        id: 'antigravity',
        name: 'Google Antigravity CLI',
        type: 'cli',
        description: 'Use your Google AI subscription',
        authCommand: getCLIAuthCommand('antigravity'),
        authHint: getCLIAuthHint('antigravity'),
    },
    {
        id: 'pi',
        name: 'Pi',
        type: 'cli',
        description: 'Use the models and accounts set up in Pi',
        authCommand: getCLIAuthCommand('pi'),
        authHint: getCLIAuthHint('pi'),
    },
    // API-based providers
    {
        id: 'openai',
        name: 'OpenAI API',
        type: 'api',
        description: 'Direct API access (requires API key)',
        envKey: 'OPENAI_API_KEY',
    },
    {
        id: 'anthropic',
        name: 'Anthropic API',
        type: 'api',
        description: 'Direct API access (requires API key)',
        envKey: 'ANTHROPIC_API_KEY',
    },
    {
        id: 'google',
        name: 'Google AI API',
        type: 'api',
        description: 'Direct API access (requires API key)',
        envKey: 'GOOGLE_AI_API_KEY',
    },
];

/**
 * Fetch available models from Ollama
 */
async function fetchOllamaModels(): Promise<string[]> {
    try {
        const response = await fetch('http://localhost:11434/api/tags');
        if (!response.ok) return [];
        const data = await response.json() as { models?: { name: string }[] };
        return (data.models || []).map(m => m.name);
    } catch {
        return [];
    }
}

/**
 * Fetch available models from LM Studio
 */
async function fetchLMStudioModels(): Promise<string[]> {
    try {
        const response = await fetch('http://localhost:1234/v1/models');
        if (!response.ok) return [];
        const data = await response.json() as { data?: { id: string }[] };
        return (data.data || []).map(m => m.id);
    } catch {
        return [];
    }
}

/**
 * Check if a local provider is running
 */
async function isLocalProviderRunning(provider: ProviderInfo): Promise<boolean> {
    if (provider.id === 'ollama') {
        const models = await fetchOllamaModels();
        return models.length > 0;
    } else if (provider.id === 'lmstudio') {
        const models = await fetchLMStudioModels();
        return models.length > 0;
    }
    return false;
}

type Screen = 'main' | 'select' | 'api-setup' | 'cli-auth' | 'model-select' | 'status' | 'success';

/**
 * Save settings to the config file; returns the error message on failure. A
 * model and thinking level belong to one provider, so choosing a provider
 * drops the ones it does not set.
 */
function trySave(values: Record<string, string>): string | null {
    try {
        saveProviderSelection(values);
        return null;
    } catch (error) {
        return error instanceof Error ? error.message : String(error);
    }
}

export function ConfigWizard() {
    const { exit } = useApp();
    const [screen, setScreen] = useState<Screen>('main');
    const [selectedIndex, setSelectedIndex] = useState(0);
    const [providers, setProviders] = useState<ProviderInfo[]>(PROVIDERS);
    const [currentProvider, setCurrentProvider] = useState<ProviderInfo | null>(null);
    const [apiKey, setApiKey] = useState('');
    const [message, setMessage] = useState('');
    const [warning, setWarning] = useState('');
    const [error, setError] = useState('');
    const [isLoading, setIsLoading] = useState(true);
    const [authRunning, setAuthRunning] = useState(false);
    const [cachedConfig, setCachedConfig] = useState<{ provider: string; useCLI: boolean; providerSource?: string } | null>(null);
    const [availableModels, setAvailableModels] = useState<string[]>([]);
    const [modelIndex, setModelIndex] = useState(0);
    const [loadingModels, setLoadingModels] = useState(false);

    // Check which CLI tools are installed and local providers running
    useEffect(() => {
        async function checkProviders() {
            const snapshots = new Map((await getHarnessSnapshots()).map((snapshot) => [snapshot.id, snapshot]));
            const updated = await Promise.all(
                PROVIDERS.map(async (p) => {
                    if (p.type === 'cli') {
                        const harness = isHarnessId(p.id) ? snapshots.get(p.id) : undefined;
                        return { ...p, installed: !!harness?.installed, harness };
                    } else if (p.type === 'local') {
                        const running = await isLocalProviderRunning(p);
                        return { ...p, installed: running, configured: running };
                    } else {
                        const configured = !!process.env[p.envKey || ''];
                        return { ...p, installed: true, configured };
                    }
                })
            );
            setProviders(updated);
            setIsLoading(false);
        }
        void checkProviders();
    }, []);

    useEffect(() => {
        try {
            const config = loadConfig();
            setCachedConfig({ provider: config.provider, useCLI: config.useCLI, providerSource: config.providerSource });
        } catch { }
    }, []);

    const currentConfig = cachedConfig || { provider: 'openai', useCLI: false, providerSource: 'default' };
    const hasProvider = currentConfig.providerSource !== 'default';

    /** Report a failure on the main menu; the process exits non-zero when the user quits. */
    function showError(text: string) {
        setError(text);
        setMessage('');
        process.exitCode = 1;
        setScreen('main');
    }

    /**
     * Report a save. A variable the shell sets wins over the config file, so
     * say so, and show the new provider as current only when it takes effect.
     */
    function showSuccess(text: string, saved: Record<string, string>, useCLI: boolean) {
        const overridden = shellOverrides(saved);
        const provider = saved.DIFFSTUDY_LLM_PROVIDER;
        if (provider && !overridden.includes('DIFFSTUDY_LLM_PROVIDER')) {
            setCachedConfig({ provider, useCLI, providerSource: 'chosen' });
        }
        setError('');
        setMessage(text);
        setWarning(formatShellOverrides(overridden) ?? '');
        process.exitCode = 0;
        setScreen('success');
    }

    useInput((input, key) => {
        // `q` is part of the key while typing one; only Esc leaves that screen.
        const typing = screen === 'api-setup';
        if (key.escape || (input === 'q' && !typing)) {
            if (screen === 'main') {
                exit();
            } else {
                setScreen('main');
                setApiKey('');
            }
            return;
        }

        if (screen === 'main') {
            if (input === '1' || input === 's') {
                setScreen('status');
            } else if (input === '2' || input === 'c') {
                setScreen('select');
                setSelectedIndex(0);
            } else if (input === '3') {
                exit();
            }
        } else if (screen === 'select') {
            if (key.upArrow || input === 'k') {
                setSelectedIndex((i) => Math.max(0, i - 1));
            } else if (key.downArrow || input === 'j') {
                setSelectedIndex((i) => Math.min(providers.length - 1, i + 1));
            } else if (key.return) {
                const provider = providers[selectedIndex];
                setCurrentProvider(provider);

                if (provider.type === 'local') {
                    // Fetch available models (wrap in IIFE since callback isn't async)
                    setLoadingModels(true);
                    void (async () => {
                        const models = provider.id === 'ollama'
                            ? await fetchOllamaModels()
                            : await fetchLMStudioModels();
                        setLoadingModels(false);

                        if (models.length === 0) {
                            showError(`${provider.name} is not running or has no models. Start it first.`);
                        } else {
                            setAvailableModels(models);
                            setModelIndex(0);
                            setScreen('model-select');
                        }
                    })();
                } else if (provider.type === 'cli') {
                    const harness = provider.harness;
                    if (!provider.installed) {
                        showError(harness?.message ?? `${provider.name} is not installed. Install it first.`);
                    } else if (harness?.blockedReason) {
                        showError(harness.blockedReason);
                    } else if (harness?.auth.status === 'authenticated') {
                        const values = { DIFFSTUDY_LLM_PROVIDER: provider.id };
                        const failure = trySave(values);
                        if (failure) {
                            showError(`Could not save to ${getConfigFilePath()}: ${failure}. Set it yourself: export DIFFSTUDY_LLM_PROVIDER=${provider.id}`);
                        } else {
                            showSuccess(`${provider.name} is signed in (${harness.auth.label ?? 'ready'}) and now selected.`, values, true);
                        }
                    } else {
                        setScreen('cli-auth');
                    }
                } else {
                    setScreen('api-setup');
                }
            }
        } else if (screen === 'api-setup') {
            if (key.return && apiKey.length > 0) {
                const provider = currentProvider!;
                const values = { [provider.envKey!]: apiKey, DIFFSTUDY_LLM_PROVIDER: provider.id };
                const failure = trySave(values);
                setApiKey('');
                if (failure) {
                    showError(`Could not save to ${getConfigFilePath()}: ${failure}. Set it yourself in your shell profile: export ${provider.envKey}=<your key> DIFFSTUDY_LLM_PROVIDER=${provider.id}`);
                } else {
                    showSuccess(`${provider.name} is set up.`, values, false);
                }
            } else if (key.backspace || key.delete) {
                setApiKey((k) => k.slice(0, -1));
            } else if (input && !key.ctrl && !key.meta) {
                setApiKey((k) => k + input);
            }
        } else if (screen === 'cli-auth') {
            if (key.return && !authRunning) {
                setAuthRunning(true);
                runAuthCommand(currentProvider!);
            }
        } else if (screen === 'model-select') {
            if (key.upArrow || input === 'k') {
                setModelIndex((i) => Math.max(0, i - 1));
            } else if (key.downArrow || input === 'j') {
                setModelIndex((i) => Math.min(availableModels.length - 1, i + 1));
            } else if (key.return && availableModels.length > 0) {
                const model = availableModels[modelIndex];
                const values = { DIFFSTUDY_LLM_PROVIDER: currentProvider!.id, DIFFSTUDY_MODEL: model };
                const failure = trySave(values);
                if (failure) {
                    showError(`Could not save to ${getConfigFilePath()}: ${failure}. Set it yourself: export DIFFSTUDY_LLM_PROVIDER=${currentProvider!.id} DIFFSTUDY_MODEL=${model}`);
                } else {
                    showSuccess(`${currentProvider!.name} is set up with ${model}.`, values, false);
                }
            }
        } else if (screen === 'success' || screen === 'status') {
            if (key.return || input) {
                setScreen('main');
                setMessage('');
            }
        }
    });

    /**
     * Hand the terminal to the provider's login command, and select the
     * provider only once it reports a successful sign-in.
     */
    function runAuthCommand(provider: ProviderInfo) {
        const authCommand = provider.authCommand;
        if (!authCommand) return;

        exit();
        console.log(`\n🔐 Running: ${authCommand.join(' ')}\n`);
        const proc = spawn(authCommand[0], authCommand.slice(1), { stdio: 'inherit' });

        const finish = (ok: boolean, text: string) => {
            console.log(`\n${text}\n`);
            process.exit(ok ? 0 : 1);
        };

        proc.on('error', (spawnError) => finish(false, `⚠️ Could not run '${authCommand.join(' ')}': ${spawnError.message}`));
        proc.on('close', (code) => {
            void (async () => {
                if (code !== 0) {
                    return finish(false, `⚠️ Sign-in did not finish, so ${provider.name} was not selected. Try '${authCommand.join(' ')}' yourself, then run 'diffstudy config' again.`);
                }
                if (isHarnessId(provider.id)) {
                    const snapshot = await probeHarness(provider.id);
                    writeHarnessCache({ ...readHarnessCache(), [provider.id]: snapshot });
                    if (snapshot.auth.status !== 'authenticated' || snapshot.blockedReason) {
                        return finish(false, `⚠️ ${snapshot.message ?? `${provider.name} does not look signed in yet`}. ${provider.name} was not selected.`);
                    }
                }
                const values = { DIFFSTUDY_LLM_PROVIDER: provider.id };
                const failure = trySave(values);
                if (failure) {
                    return finish(false, `⚠️ Signed in, but could not save to ${getConfigFilePath()}: ${failure}. Set it yourself: export DIFFSTUDY_LLM_PROVIDER=${provider.id}`);
                }
                const overridden = formatShellOverrides(shellOverrides(values));
                finish(true, `✅ ${provider.name} is signed in and now selected. Check every provider with 'diffstudy config --status'.${overridden ? `\n⚠️ ${overridden}` : ''}`);
            })();
        });
    }

    if (isLoading) {
        return (
            <Box flexDirection="column" padding={1}>
                <Text color="cyan">🔍 Checking available providers...</Text>
            </Box>
        );
    }

    // Main Menu
    if (screen === 'main') {
        return (
            <Box flexDirection="column" padding={1}>
                <Box marginBottom={1}>
                    <Text bold color="cyan">🔧 DiffStudy Configuration</Text>
                </Box>

                {message && (
                    <Box marginBottom={1}>
                        <Text color="green">✅ {message}</Text>
                    </Box>
                )}
                {error && (
                    <Box marginBottom={1}>
                        <Text color="red">{error}</Text>
                    </Box>
                )}

                <Box marginBottom={1}>
                    <Text dimColor>Current provider: </Text>
                    {hasProvider
                        ? <Text bold color="yellow">{currentConfig.provider}</Text>
                        : <Text dimColor>none yet</Text>}
                    {hasProvider && currentConfig.useCLI && <Text dimColor> (CLI-based)</Text>}
                </Box>

                <Box flexDirection="column" marginTop={1}>
                    <Text>[1] View Status</Text>
                    <Text>[2] Configure Provider</Text>
                    <Text>[3] Quit</Text>
                </Box>

                <Box marginTop={1}>
                    <Text dimColor>Press a number, or q to quit</Text>
                </Box>
            </Box>
        );
    }

    // Status Screen
    if (screen === 'status') {
        return (
            <Box flexDirection="column" padding={1}>
                <Box marginBottom={1}>
                    <Text bold color="cyan">📊 Provider Status</Text>
                </Box>

                <Box flexDirection="column">
                    <Text bold dimColor>Local LLM (free & private):</Text>
                    {providers.filter(p => p.type === 'local').map(p => (
                        <Box key={p.id}>
                            <Text color={p.installed ? 'green' : 'gray'}>
                                {p.installed ? '✓' : '○'} {p.name}
                            </Text>
                            <Text dimColor> - {p.installed ? 'Running' : 'Not running'}</Text>
                            {hasProvider && p.id === currentConfig.provider && <Text color="cyan"> (active)</Text>}
                        </Box>
                    ))}
                </Box>

                <Box flexDirection="column" marginTop={1}>
                    <Text bold dimColor>CLI-based (use your subscriptions):</Text>
                    {providers.filter(p => p.type === 'cli').map(p => (
                        <Box key={p.id} flexDirection="column">
                            <Box>
                                <Text color={harnessColor(p)}>
                                    {p.installed ? '✓' : '○'} {p.name}
                                </Text>
                                <Text dimColor> - {harnessSummary(p)}</Text>
                                {hasProvider && p.id === currentConfig.provider && <Text color="cyan"> (active)</Text>}
                            </Box>
                            {p.harness && p.harness.status !== 'ready' && p.harness.message && (
                                <Text dimColor>    {p.harness.message}</Text>
                            )}
                        </Box>
                    ))}
                </Box>

                <Box flexDirection="column" marginTop={1}>
                    <Text bold dimColor>API-based (requires API key):</Text>
                    {providers.filter(p => p.type === 'api').map(p => (
                        <Box key={p.id}>
                            <Text color={p.configured ? 'green' : 'gray'}>
                                {p.configured ? '✓' : '○'} {p.name}
                            </Text>
                            <Text dimColor> - {p.configured ? 'Configured' : 'Not configured'}</Text>
                            {hasProvider && p.id === currentConfig.provider && <Text color="cyan"> (active)</Text>}
                        </Box>
                    ))}
                </Box>

                <Box marginTop={1}>
                    <Text dimColor>Press any key to go back</Text>
                </Box>
            </Box>
        );
    }

    // Provider Selection
    if (screen === 'select') {
        return (
            <Box flexDirection="column" padding={1}>
                <Box marginBottom={1}>
                    <Text bold color="cyan">🔌 Select a Provider</Text>
                </Box>

                <Box flexDirection="column" marginBottom={1}>
                    <Text bold dimColor>Local LLM (free & private):</Text>
                    {providers.filter(p => p.type === 'local').map((p) => {
                        const realIndex = providers.indexOf(p);
                        return (
                            <Box key={p.id}>
                                <Text color={selectedIndex === realIndex ? 'cyan' : 'white'}>
                                    {selectedIndex === realIndex ? '▸ ' : '  '}
                                    {p.installed ? '✓' : '○'} {p.name}
                                </Text>
                                <Text dimColor> - {p.description}</Text>
                                {!p.installed && <Text color="yellow"> (not running)</Text>}
                            </Box>
                        );
                    })}
                </Box>

                <Box flexDirection="column" marginBottom={1}>
                    <Text bold dimColor>CLI-based (Use your subscription):</Text>
                    {providers.filter(p => p.type === 'cli').map((p) => {
                        const realIndex = providers.indexOf(p);
                        return (
                            <Box key={p.id}>
                                <Text color={selectedIndex === realIndex ? 'cyan' : 'white'}>
                                    {selectedIndex === realIndex ? '▸ ' : '  '}
                                    {p.installed ? '✓' : '○'} {p.name}
                                </Text>
                                <Text dimColor> - {p.description}</Text>
                                <Text color={harnessColor(p)}> ({harnessSummary(p)})</Text>
                            </Box>
                        );
                    })}
                </Box>

                <Box flexDirection="column">
                    <Text bold dimColor>API-based (pay-per-use):</Text>
                    {providers.filter(p => p.type === 'api').map((p) => {
                        const realIndex = providers.indexOf(p);
                        return (
                            <Box key={p.id}>
                                <Text color={selectedIndex === realIndex ? 'cyan' : 'white'}>
                                    {selectedIndex === realIndex ? '▸ ' : '  '}
                                    {p.configured ? '✓' : '○'} {p.name}
                                </Text>
                                <Text dimColor> - {p.description}</Text>
                            </Box>
                        );
                    })}
                </Box>

                <Box marginTop={1}>
                    <Text dimColor>↑/↓ to navigate, Enter to select, Esc to go back</Text>
                </Box>
            </Box>
        );
    }

    // CLI Auth Screen
    if (screen === 'cli-auth' && currentProvider) {
        const authHints = currentProvider.authHint || [];
        return (
            <Box flexDirection="column" padding={1}>
                <Box marginBottom={1}>
                    <Text bold color="cyan">🔐 Authenticate {currentProvider.name}</Text>
                </Box>

                <Text>This will start the login flow:</Text>
                <Box marginY={1}>
                    <Text color="yellow" bold>{currentProvider.authCommand?.join(' ')}</Text>
                </Box>

                <Text dimColor>This opens an interactive session.</Text>
                {authHints.map((hint: string) => (
                    <Text key={hint} dimColor>{hint}</Text>
                ))}
                <Text dimColor>{currentProvider.name} is selected once the sign-in succeeds.</Text>

                <Box marginTop={1}>
                    <Text>Press Enter to continue, Esc to cancel</Text>
                </Box>
            </Box>
        );
    }

    // Model Selection Screen (for Ollama/LM Studio)
    if (screen === 'model-select' && currentProvider) {
        if (loadingModels) {
            return (
                <Box flexDirection="column" padding={1}>
                    <Text color="cyan">⏳ Loading models from {currentProvider.name}...</Text>
                </Box>
            );
        }

        return (
            <Box flexDirection="column" padding={1}>
                <Box marginBottom={1}>
                    <Text bold color="cyan">🤖 Select a Model ({currentProvider.name})</Text>
                </Box>

                <Box flexDirection="column" marginBottom={1}>
                    {availableModels.map((model, i) => (
                        <Box key={model}>
                            <Text color={modelIndex === i ? 'cyan' : 'white'}>
                                {modelIndex === i ? '▸ ' : '  '}{model}
                            </Text>
                        </Box>
                    ))}
                </Box>

                <Box marginTop={1}>
                    <Text dimColor>↑/↓ to navigate, Enter to select, Esc to go back</Text>
                </Box>
            </Box>
        );
    }

    // API Key Setup Screen
    if (screen === 'api-setup' && currentProvider) {
        return (
            <Box flexDirection="column" padding={1}>
                <Box marginBottom={1}>
                    <Text bold color="cyan">🔑 Configure {currentProvider.name}</Text>
                </Box>

                <Text>Enter your API key:</Text>
                <Box marginY={1}>
                    <Text color="yellow">{apiKey.length > 0 ? '•'.repeat(apiKey.length) : '(type your key)'}</Text>
                </Box>

                <Text dimColor>Your key will be saved to {getConfigFilePath()}</Text>
                <Text dimColor>Environment variable: {currentProvider.envKey}</Text>

                <Box marginTop={1}>
                    <Text dimColor>Press Enter to save, Esc to cancel</Text>
                </Box>
            </Box>
        );
    }

    // Success Screen
    if (screen === 'success') {
        return (
            <Box flexDirection="column" padding={1}>
                <Box marginBottom={1}>
                    <Text bold color="green">✅ Configuration Saved!</Text>
                </Box>

                <Text>{message}</Text>
                <Text dimColor>Saved to {getConfigFilePath()}</Text>
                {warning && (
                    <Box marginTop={1}>
                        <Text color="yellow">{warning}</Text>
                    </Box>
                )}

                <Box marginTop={1} flexDirection="column">
                    <Text dimColor>DiffStudy commands started from now on use it. Restart a running dashboard or web UI to pick it up.</Text>
                </Box>

                <Box marginTop={1}>
                    <Text>Press any key to continue</Text>
                </Box>
            </Box>
        );
    }

    return null;
}
