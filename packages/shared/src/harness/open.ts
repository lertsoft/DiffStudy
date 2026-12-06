/** Open a file or URL with the system's default handler. */
export function openInBrowser(target: string, platform: NodeJS.Platform = process.platform): void {
    const argv = platform === 'darwin'
        ? ['open', target]
        : platform === 'win32'
            ? ['cmd', '/c', 'start', '""', target]
            : ['xdg-open', target];
    Bun.spawn(argv, { stdout: 'ignore', stderr: 'ignore', stdin: 'ignore' });
}
