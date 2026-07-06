import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

type HostOptionMap = Record<string, string>;

interface SshHost {
  alias: string;
  hostName?: string;
  user?: string;
  port?: string;
  identityFile?: string;
  source: string;
  isFavorite?: boolean;
}

const favoriteHostsKey = 'favoriteHosts';
const openPanels = new Set<HostsPanel>();
let activeProvider: HostsViewProvider | undefined;
let extensionContext: vscode.ExtensionContext;

export function activate(context: vscode.ExtensionContext) {
  extensionContext = context;
  activeProvider = new HostsViewProvider(context.extensionUri);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(HostsViewProvider.viewType, activeProvider),
    vscode.commands.registerCommand('sshHostThumbnails.showHosts', () => {
      HostsPanel.createOrShow(context.extensionUri);
    }),
    vscode.commands.registerCommand('sshHostThumbnails.refreshHosts', async () => {
      await refreshAllHostsViews();
    }),
    vscode.workspace.onDidChangeConfiguration(async (event) => {
      if (event.affectsConfiguration('sshHostThumbnails')) {
        await refreshAllHostsViews();
      }
    })
  );
}

export function deactivate() {
  openPanels.clear();
}

class HostsViewProvider implements vscode.WebviewViewProvider {
  static readonly viewType = 'sshHostThumbnails.hostsView';

  private view?: vscode.WebviewView;

  constructor(private readonly extensionUri: vscode.Uri) {}

  resolveWebviewView(webviewView: vscode.WebviewView) {
    this.view = webviewView;
    configureWebview(webviewView.webview, this.extensionUri);
    registerMessageHandler(webviewView.webview);
    void this.refresh();
  }

  async refresh() {
    if (!this.view) {
      return;
    }

    this.view.webview.html = await renderHostsHtml(this.view.webview);
  }
}

class HostsPanel {
  static current?: HostsPanel;

  private readonly panel: vscode.WebviewPanel;

  private constructor(panel: vscode.WebviewPanel, extensionUri: vscode.Uri) {
    this.panel = panel;
    configureWebview(this.panel.webview, extensionUri);
    registerMessageHandler(this.panel.webview);

    this.panel.onDidDispose(() => {
      openPanels.delete(this);
      if (HostsPanel.current === this) {
        HostsPanel.current = undefined;
      }
    });
  }

  static createOrShow(extensionUri: vscode.Uri) {
    if (HostsPanel.current) {
      HostsPanel.current.panel.reveal(vscode.ViewColumn.One);
      void HostsPanel.current.refresh();
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      'sshHostThumbnails.hostsPanel',
      'SSH Hosts',
      vscode.ViewColumn.One,
      {}
    );

    const hostsPanel = new HostsPanel(panel, extensionUri);
    HostsPanel.current = hostsPanel;
    openPanels.add(hostsPanel);
    void hostsPanel.refresh();
  }

  async refresh() {
    this.panel.webview.html = await renderHostsHtml(this.panel.webview);
  }
}

function configureWebview(webview: vscode.Webview, extensionUri: vscode.Uri) {
  webview.options = {
    enableScripts: true,
    localResourceRoots: [extensionUri]
  };
}

function registerMessageHandler(webview: vscode.Webview) {
  webview.onDidReceiveMessage(async (message: { command?: string; host?: string }) => {
    if (message.command === 'connect' && message.host) {
      await connectToHost(message.host);
      return;
    }

    if (message.command === 'toggleFavorite' && message.host) {
      await toggleFavorite(message.host);
      await refreshAllHostsViews();
      return;
    }

    if (message.command === 'refresh') {
      await refreshAllHostsViews();
    }
  });
}

async function refreshAllHostsViews() {
  await activeProvider?.refresh();
  await Promise.all([...openPanels].map((panel) => panel.refresh()));
}

async function connectToHost(hostAlias: string) {
  const remotePath = getRemotePath();
  const remoteUri = vscode.Uri.from({
    scheme: 'vscode-remote',
    authority: `ssh-remote+${hostAlias}`,
    path: remotePath
  });

  try {
    await vscode.commands.executeCommand('vscode.openFolder', remoteUri, false);
  } catch (error) {
    const details = error instanceof Error ? error.message : String(error);
    void vscode.window.showErrorMessage(`Unable to connect to ${hostAlias}: ${details}`);
  }
}

async function renderHostsHtml(webview: vscode.Webview) {
  const nonce = createNonce();
  const csp = [
    "default-src 'none'",
    `style-src ${webview.cspSource} 'nonce-${nonce}'`,
    `script-src 'nonce-${nonce}'`
  ].join('; ');

  try {
    const hosts = await readSshHosts();
    return createHtml(nonce, csp, hosts);
  } catch (error) {
    const details = error instanceof Error ? error.message : String(error);
    return createHtml(nonce, csp, [], details);
  }
}

function createHtml(nonce: string, csp: string, hosts: SshHost[], error?: string) {
  const cards = hosts.map(renderHostCard).join('');
  const emptyState = hosts.length === 0 && !error
    ? '<section class="empty">No hosts found in your SSH config.</section>'
    : '';
  const errorState = error
    ? `<section class="error">${escapeHtml(error)}</section>`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <style nonce="${nonce}">
    :root {
      color-scheme: var(--vscode-color-scheme);
    }

    body {
      margin: 0;
      padding: 16px;
      color: var(--vscode-foreground);
      background: var(--vscode-editor-background);
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size);
    }

    .toolbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 16px;
    }

    h1 {
      margin: 0;
      font-size: 18px;
      font-weight: 650;
      letter-spacing: 0;
    }

    .refresh {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-width: 32px;
      height: 32px;
      border: 1px solid var(--vscode-button-border, transparent);
      border-radius: 4px;
      color: var(--vscode-button-foreground);
      background: var(--vscode-button-background);
      cursor: pointer;
    }

    .refresh:hover {
      background: var(--vscode-button-hoverBackground);
    }

    .searchRow {
      display: flex;
      align-items: center;
      gap: 10px;
      margin-bottom: 16px;
    }

    .search {
      width: 100%;
      min-height: 34px;
      box-sizing: border-box;
      border: 1px solid var(--vscode-input-border, transparent);
      border-radius: 4px;
      color: var(--vscode-input-foreground);
      background: var(--vscode-input-background);
      padding: 6px 10px;
      font: inherit;
      outline: none;
    }

    .search:focus {
      border-color: var(--vscode-focusBorder);
    }

    .count {
      color: var(--vscode-descriptionForeground);
      white-space: nowrap;
      font-size: 12px;
    }

    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
      gap: 12px;
    }

    .card {
      display: flex;
      flex-direction: column;
      min-height: 148px;
      border: 1px solid var(--vscode-panel-border);
      border-radius: 8px;
      background: var(--vscode-sideBar-background);
      overflow: hidden;
    }

    .thumb {
      display: grid;
      grid-template-columns: 42px 1fr 32px;
      gap: 10px;
      align-items: start;
      padding: 14px;
      border-bottom: 1px solid var(--vscode-panel-border);
    }

    .glyph {
      display: grid;
      place-items: center;
      width: 42px;
      height: 42px;
      border-radius: 6px;
      color: var(--vscode-textLink-foreground);
      background: color-mix(in srgb, var(--vscode-textLink-foreground) 16%, transparent);
      font-size: 20px;
      font-weight: 700;
    }

    .favorite {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 32px;
      height: 32px;
      border: 1px solid transparent;
      border-radius: 4px;
      color: var(--vscode-descriptionForeground);
      background: transparent;
      cursor: pointer;
      font-size: 18px;
      line-height: 1;
    }

    .favorite:hover {
      color: var(--vscode-foreground);
      background: var(--vscode-toolbar-hoverBackground);
    }

    .favorite.isFavorite {
      color: var(--vscode-charts-yellow);
    }

    .title {
      margin: 0;
      font-size: 14px;
      font-weight: 650;
      overflow-wrap: anywhere;
    }

    .subtitle {
      margin-top: 4px;
      color: var(--vscode-descriptionForeground);
      overflow-wrap: anywhere;
      line-height: 1.35;
    }

    dl {
      display: grid;
      grid-template-columns: auto 1fr;
      gap: 4px 8px;
      margin: 0;
      padding: 12px 14px;
      color: var(--vscode-descriptionForeground);
      line-height: 1.35;
    }

    dt {
      color: var(--vscode-foreground);
      font-weight: 600;
    }

    dd {
      margin: 0;
      overflow-wrap: anywhere;
    }

    .actions {
      margin-top: auto;
      padding: 0 14px 14px;
    }

    .connect {
      width: 100%;
      min-height: 32px;
      border: 1px solid var(--vscode-button-border, transparent);
      border-radius: 4px;
      color: var(--vscode-button-foreground);
      background: var(--vscode-button-background);
      cursor: pointer;
      font: inherit;
      font-weight: 600;
    }

    .connect:hover {
      background: var(--vscode-button-hoverBackground);
    }

    .empty,
    .noResults,
    .error {
      padding: 14px;
      border: 1px solid var(--vscode-panel-border);
      border-radius: 8px;
      background: var(--vscode-sideBar-background);
      line-height: 1.45;
    }

    .error {
      color: var(--vscode-errorForeground);
    }

    .hidden {
      display: none;
    }
  </style>
</head>
<body>
  <header class="toolbar">
    <h1>SSH Hosts</h1>
    <button class="refresh" type="button" title="Refresh" aria-label="Refresh" data-command="refresh">↻</button>
  </header>
  <div class="searchRow">
    <input id="searchInput" class="search" type="search" placeholder="Search hosts" autocomplete="off" spellcheck="false">
    <span id="count" class="count"></span>
  </div>
  ${errorState}
  ${emptyState}
  <section id="noResults" class="noResults hidden">No hosts match your search.</section>
  <main id="grid" class="grid">${cards}</main>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const searchInput = document.getElementById('searchInput');
    const count = document.getElementById('count');
    const noResults = document.getElementById('noResults');
    const cards = Array.from(document.querySelectorAll('.card'));
    const previousState = vscode.getState() || {};

    if (typeof previousState.query === 'string') {
      searchInput.value = previousState.query;
    }

    function applyFilter() {
      const query = searchInput.value.trim().toLowerCase();
      let visible = 0;

      for (const card of cards) {
        const matches = !query || card.dataset.search.includes(query);
        card.classList.toggle('hidden', !matches);
        if (matches) {
          visible += 1;
        }
      }

      count.textContent = cards.length ? visible + '/' + cards.length : '';
      noResults.classList.toggle('hidden', visible > 0 || cards.length === 0);
      vscode.setState({ query });
    }

    searchInput.addEventListener('input', applyFilter);
    applyFilter();

    document.addEventListener('click', (event) => {
      const button = event.target.closest('button[data-command]');
      if (!button) {
        return;
      }

      vscode.postMessage({
        command: button.dataset.command,
        host: button.dataset.host
      });
    });
  </script>
</body>
</html>`;
}

function renderHostCard(host: SshHost) {
  const destination = host.hostName ?? host.alias;
  const glyph = host.alias.slice(0, 2).toUpperCase();
  const favoriteClass = host.isFavorite ? ' favorite isFavorite' : ' favorite';
  const favoriteIcon = host.isFavorite ? '★' : '☆';
  const favoriteLabel = host.isFavorite ? 'Remove favorite' : 'Add favorite';
  const searchableText = [
    host.alias,
    host.hostName,
    host.user,
    host.port,
    host.identityFile,
    path.basename(host.source)
  ].filter(Boolean).join(' ').toLowerCase();
  const detailRows: Array<[string, string | undefined]> = [
    ['User', host.user],
    ['Port', host.port],
    ['Key', host.identityFile],
    ['File', path.basename(host.source)]
  ];
  const details = detailRows
    .filter(([, value]) => Boolean(value))
    .map(([label, value]) => `<dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value ?? '')}</dd>`)
    .join('');

  return `<article class="card" data-search="${escapeAttribute(searchableText)}">
    <div class="thumb">
      <div class="glyph" aria-hidden="true">${escapeHtml(glyph)}</div>
      <div>
        <h2 class="title">${escapeHtml(host.alias)}</h2>
        <div class="subtitle">${escapeHtml(destination)}</div>
      </div>
      <button class="${favoriteClass}" type="button" title="${favoriteLabel}" aria-label="${favoriteLabel}" data-command="toggleFavorite" data-host="${escapeAttribute(host.alias)}">${favoriteIcon}</button>
    </div>
    <dl>${details}</dl>
    <div class="actions">
      <button class="connect" type="button" data-command="connect" data-host="${escapeAttribute(host.alias)}">Connect</button>
    </div>
  </article>`;
}

async function readSshHosts() {
  const configPath = getConfigPath();
  const hosts = await parseConfigFile(configPath, new Set());
  const excludeWildcardHosts = getExtensionConfig().get<boolean>('excludeWildcardHosts', true);
  const favorites = getFavoriteHosts();
  const unique = new Map<string, SshHost>();

  for (const host of hosts) {
    if (excludeWildcardHosts && hasWildcard(host.alias)) {
      continue;
    }

    if (!unique.has(host.alias)) {
      unique.set(host.alias, {
        ...host,
        isFavorite: favorites.has(host.alias)
      });
    }
  }

  return [...unique.values()].sort((left, right) => {
    if (left.isFavorite !== right.isFavorite) {
      return left.isFavorite ? -1 : 1;
    }

    return left.alias.localeCompare(right.alias);
  });
}

async function toggleFavorite(hostAlias: string) {
  const favorites = getFavoriteHosts();

  if (favorites.has(hostAlias)) {
    favorites.delete(hostAlias);
  } else {
    favorites.add(hostAlias);
  }

  await extensionContext.globalState.update(favoriteHostsKey, [...favorites].sort());
}

function getFavoriteHosts() {
  return new Set(extensionContext.globalState.get<string[]>(favoriteHostsKey, []));
}

async function parseConfigFile(filePath: string, visited: Set<string>): Promise<SshHost[]> {
  const resolvedPath = path.resolve(filePath);

  if (visited.has(resolvedPath)) {
    return [];
  }

  visited.add(resolvedPath);

  const content = await fs.readFile(resolvedPath, 'utf8');
  const hosts: SshHost[] = [];
  let currentAliases: string[] = [];
  let currentOptions: HostOptionMap = {};

  const flushCurrentBlock = () => {
    if (currentAliases.length === 0) {
      currentOptions = {};
      return;
    }

    for (const alias of currentAliases) {
      hosts.push({
        alias,
        hostName: currentOptions.hostname,
        user: currentOptions.user,
        port: currentOptions.port,
        identityFile: currentOptions.identityfile,
        source: resolvedPath
      });
    }

    currentAliases = [];
    currentOptions = {};
  };

  const lines = content.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = stripComment(rawLine).trim();
    if (!line) {
      continue;
    }

    const [keyword, ...valueParts] = line.split(/\s+/);
    const value = valueParts.join(' ').trim();

    if (!keyword || !value) {
      continue;
    }

    const normalizedKeyword = keyword.toLowerCase();

    if (normalizedKeyword === 'include') {
      const includePaths = await resolveIncludePaths(value, path.dirname(resolvedPath));
      for (const includePath of includePaths) {
        hosts.push(...await parseConfigFile(includePath, visited));
      }
      continue;
    }

    if (normalizedKeyword === 'host') {
      flushCurrentBlock();
      currentAliases = valueParts.filter((part) => !part.startsWith('!'));
      continue;
    }

    if (currentAliases.length > 0) {
      currentOptions[normalizedKeyword] = unquote(value);
    }
  }

  flushCurrentBlock();
  return hosts;
}

async function resolveIncludePaths(value: string, baseDir: string) {
  const patterns = splitSshWords(value);
  const includePaths: string[] = [];

  for (const pattern of patterns) {
    const expandedPattern = expandPath(pattern, baseDir);

    if (hasWildcard(expandedPattern)) {
      includePaths.push(...await expandGlob(expandedPattern));
      continue;
    }

    if (await exists(expandedPattern)) {
      includePaths.push(expandedPattern);
    }
  }

  return includePaths;
}

async function expandGlob(pattern: string) {
  const parsed = path.parse(pattern);
  const relativePattern = path.relative(parsed.root, pattern);
  const segments = relativePattern.split(path.sep).filter(Boolean);
  const results: string[] = [];

  await walkGlob(parsed.root, segments, results);
  return results;
}

async function walkGlob(currentDir: string, segments: string[], results: string[]) {
  if (segments.length === 0) {
    if (await exists(currentDir)) {
      results.push(currentDir);
    }
    return;
  }

  const [segment, ...rest] = segments;

  if (segment === '**') {
    await walkGlob(currentDir, rest, results);
    const entries = await safeReadDir(currentDir);
    for (const entry of entries) {
      if (entry.isDirectory()) {
        await walkGlob(path.join(currentDir, entry.name), segments, results);
      }
    }
    return;
  }

  if (!hasWildcard(segment)) {
    await walkGlob(path.join(currentDir, segment), rest, results);
    return;
  }

  const matcher = wildcardToRegExp(segment);
  const entries = await safeReadDir(currentDir);

  for (const entry of entries) {
    if (matcher.test(entry.name)) {
      await walkGlob(path.join(currentDir, entry.name), rest, results);
    }
  }
}

async function safeReadDir(dirPath: string) {
  try {
    return await fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function exists(filePath: string) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

function getConfigPath() {
  const configPath = getExtensionConfig().get<string>('configPath', '~/.ssh/config');
  return expandPath(configPath, os.homedir());
}

function getRemotePath() {
  const remotePath = getExtensionConfig().get<string>('remotePath', '/') || '/';
  return remotePath.startsWith('/') ? remotePath : `/${remotePath}`;
}

function getExtensionConfig() {
  return vscode.workspace.getConfiguration('sshHostThumbnails');
}

function expandPath(input: string, baseDir: string) {
  const expanded = unquote(input)
    .replace(/^~(?=$|[/\\])/, os.homedir())
    .replace(/\$(\w+)|\$\{(\w+)\}/g, (_, shortName: string, longName: string) => {
      return process.env[shortName || longName] ?? '';
    });

  return path.isAbsolute(expanded) ? expanded : path.resolve(baseDir, expanded);
}

function splitSshWords(value: string) {
  const words: string[] = [];
  const matches = value.matchAll(/"([^"]*)"|'([^']*)'|[^\s]+/g);

  for (const match of matches) {
    words.push(match[1] ?? match[2] ?? match[0]);
  }

  return words;
}

function stripComment(line: string) {
  let quote: '"' | "'" | undefined;

  for (let index = 0; index < line.length; index += 1) {
    const character = line[index];

    if ((character === '"' || character === "'") && line[index - 1] !== '\\') {
      quote = quote === character ? undefined : character;
    }

    if (character === '#' && !quote && (index === 0 || /\s/.test(line[index - 1]))) {
      return line.slice(0, index);
    }
  }

  return line;
}

function unquote(value: string) {
  return value.replace(/^["']|["']$/g, '');
}

function hasWildcard(value: string) {
  return /[*?]/.test(value);
}

function wildcardToRegExp(pattern: string) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const regex = escaped.replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${regex}$`);
}

function createNonce() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let text = '';

  for (let index = 0; index < 32; index += 1) {
    text += chars.charAt(Math.floor(Math.random() * chars.length));
  }

  return text;
}

function escapeHtml(value: string) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function escapeAttribute(value: string) {
  return escapeHtml(value).replace(/`/g, '&#096;');
}
