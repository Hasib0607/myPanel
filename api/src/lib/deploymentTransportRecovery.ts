export function githubHttpsRepositoryUrl(value: string | null | undefined) {
  if (!value) return null;
  const match = value.match(/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i);
  if (!match || [match[1], match[2]].some((part) => part === "." || part === "..")) return null;
  return `https://github.com/${match[1]}/${match[2]}.git`;
}

export function sourceTransportFailure(text: string) {
  if (/host key verification failed|remote host identification has changed/i.test(text)) {
    return { retry: false, category: "ssh_host_identity", hint: "Verify the Git server host key through a trusted channel and update known_hosts. Host verification was not disabled." };
  }
  if (/permission denied.*publickey|authentication failed|invalid username or (?:password|token)|could not read username|repository not found|access denied|token.*expired|expired.*(?:token|key)/i.test(text)) {
    return { retry: false, category: "repository_credentials", hint: "Reconnect repository access or replace the expired/revoked deploy key or token. The existing running release is retained when source sync fails." };
  }
  if (/certificate (?:problem|verify failed)|SSL certificate|SSL peer certificate/i.test(text)) {
    return { retry: false, category: "git_tls", hint: "Check the Git server certificate, system clock and trusted CA store. Git TLS verification was not disabled." };
  }
  if (/timed? out|temporary failure|could not resolve host|connection (?:reset|refused|closed)|network is unreachable|remote end hung up|HTTP (?:429|50[0234])|error: (?:429|50[0234])|TLS connection was non-properly terminated/i.test(text)) {
    return { retry: true, category: "repository_network", hint: "Temporary repository network failure; retry after connectivity recovers." };
  }
  return { retry: false, category: "source_sync", hint: "Review the source sync log; the requested revision must be fetched and verified before deployment." };
}

export async function retrySourceTransport<T>(operation: () => Promise<T>, onRetry: (attempt: number, error: Error) => Promise<void>, sleep: (ms: number) => Promise<unknown>) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      const policy = sourceTransportFailure(failure.message);
      if (!policy.retry || attempt >= 3) throw new Error(`[${policy.category}] ${policy.hint}\n${failure.message}`, { cause: failure });
      await onRetry(attempt, failure);
      await sleep(attempt * 2000);
    }
  }
}

// Call only after local runtime health passes and the original route error was TLS.
export async function tlsRepairWarning(operation: () => Promise<string | null>, fatal: (error: unknown) => boolean) {
  try {
    return await operation();
  } catch (error) {
    if (fatal(error)) throw error;
    return `Public HTTPS needs attention; the application passed local health and remains active. ${error instanceof Error ? error.message : String(error)}`;
  }
}
