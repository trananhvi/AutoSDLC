export class GitHubError extends Error {
  constructor(readonly status: number, readonly path: string, readonly body: unknown) {
    const message = (body as { message?: string })?.message ?? JSON.stringify(body).slice(0, 200);
    super(`GitHub ${path} failed with ${status}: ${message}`);
    this.name = 'GitHubError';
  }
}

export interface PullRequest {
  number: number;
  url: string;
  state: string;
  merged: boolean;
  headSha: string;
  mergeable: boolean | null;
}

export interface CreatePullRequestInput {
  title: string;
  head: string;
  base: string;
  body: string;
  draft?: boolean;
}

/**
 * The GitHub REST surface the orchestrator needs.
 *
 * Deliberately used from the orchestrator only — agents get no token and no
 * network tools, so the ability to open, comment on, or merge a pull request
 * never enters the agent's reach.
 */
export class GitHubClient {
  constructor(
    private readonly token: string,
    readonly owner: string,
    readonly repo: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  get repoUrl(): string {
    return `https://github.com/${this.owner}/${this.repo}`;
  }

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await this.fetchImpl(`https://api.github.com${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'autosdlc',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

    const text = await response.text();
    const parsed: unknown = text.length > 0 ? JSON.parse(text) : {};
    if (!response.ok) throw new GitHubError(response.status, `${method} ${path}`, parsed);
    return parsed as T;
  }

  async createPullRequest(input: CreatePullRequestInput): Promise<PullRequest> {
    const pr = await this.request<RawPullRequest>('POST', `/repos/${this.owner}/${this.repo}/pulls`, {
      title: input.title,
      head: input.head,
      base: input.base,
      body: input.body,
      draft: input.draft ?? false,
      maintainer_can_modify: true,
    });
    return toPullRequest(pr);
  }

  /** Existing open PR for a branch, so a retried run reuses it instead of failing. */
  async findOpenPullRequest(head: string): Promise<PullRequest | null> {
    const list = await this.request<RawPullRequest[]>(
      'GET',
      `/repos/${this.owner}/${this.repo}/pulls?state=open&head=${encodeURIComponent(`${this.owner}:${head}`)}`,
    );
    return list.length > 0 ? toPullRequest(list[0]!) : null;
  }

  async getPullRequest(number: number): Promise<PullRequest> {
    return toPullRequest(
      await this.request<RawPullRequest>('GET', `/repos/${this.owner}/${this.repo}/pulls/${number}`),
    );
  }

  async commentOnPullRequest(number: number, body: string): Promise<void> {
    await this.request('POST', `/repos/${this.owner}/${this.repo}/issues/${number}/comments`, { body });
  }

  async mergePullRequest(number: number, method: 'squash' | 'merge' | 'rebase' = 'squash'): Promise<void> {
    await this.request('PUT', `/repos/${this.owner}/${this.repo}/pulls/${number}/merge`, {
      merge_method: method,
    });
  }

  async deleteBranch(branch: string): Promise<void> {
    await this.request(
      'DELETE',
      `/repos/${this.owner}/${this.repo}/git/refs/heads/${encodeURIComponent(branch)}`,
    );
  }

  /** Cheap credential and reachability check. */
  async verify(): Promise<{ login: string; repoFullName: string; defaultBranch: string }> {
    const user = await this.request<{ login: string }>('GET', '/user');
    const repo = await this.request<{ full_name: string; default_branch: string }>(
      'GET',
      `/repos/${this.owner}/${this.repo}`,
    );
    return { login: user.login, repoFullName: repo.full_name, defaultBranch: repo.default_branch };
  }
}

interface RawPullRequest {
  number: number;
  html_url: string;
  state: string;
  merged?: boolean;
  mergeable?: boolean | null;
  head: { sha: string };
}

function toPullRequest(pr: RawPullRequest): PullRequest {
  return {
    number: pr.number,
    url: pr.html_url,
    state: pr.state,
    merged: pr.merged ?? false,
    headSha: pr.head.sha,
    mergeable: pr.mergeable ?? null,
  };
}
