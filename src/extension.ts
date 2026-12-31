import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import {
  LanguageClient,
  LanguageClientOptions,
  ServerOptions,
  State,
} from "vscode-languageclient/node";

let client: LanguageClient | undefined;
let statusBarItem: vscode.StatusBarItem | undefined;
let outputChannel: vscode.OutputChannel | undefined;
let shownMissingNotice = false;
let manifestRestartTimer: NodeJS.Timeout | undefined;

const INSTALL_URL = "https://blood-lang.org";

const GUIDE_TOPICS = [
  "overview",
  "std",
  "packages",
  "ffi",
  "effects",
  "bytes",
  "concurrency",
  "testing",
  "ui",
  "perf",
  "style",
  "naming",
  "list",
];

function findBloodExecutable(): string | undefined {
  const configured = vscode.workspace
    .getConfiguration("blood")
    .get<string>("path", "")
    .trim();
  if (configured.length > 0) {
    return fs.existsSync(configured) ? configured : undefined;
  }

  const exeName = process.platform === "win32" ? "blood.exe" : "blood";
  const envPath = process.env.PATH ?? "";
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) {
      continue;
    }
    const candidate = path.join(dir, exeName);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  const fallbackCandidates: string[] = [];
  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    fallbackCandidates.push(
      path.join(process.env.LOCALAPPDATA, "Programs", "Blood", "bin", "blood.exe")
    );
  } else {
    fallbackCandidates.push(path.join(os.homedir(), ".blood", "bin", "blood"));
    fallbackCandidates.push(path.join(os.homedir(), ".local", "blood", "blood"));
  }

  for (const candidate of fallbackCandidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function findRootUpwards(startDir: string, marker: string): string | undefined {
  let current = path.resolve(startDir);
  while (true) {
    if (fs.existsSync(path.join(current, marker))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
}

function resolveProjectRoot(filePath?: string): string | undefined {
  if (filePath) {
    const startDir = path.dirname(filePath);
    return (
      findRootUpwards(startDir, "workspace.blood") ??
      findRootUpwards(startDir, "package.blood") ??
      findRootUpwards(startDir, ".git") ??
      startDir
    );
  }

  const firstFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!firstFolder) {
    return undefined;
  }
  return (
    findRootUpwards(firstFolder, "workspace.blood") ??
    findRootUpwards(firstFolder, "package.blood") ??
    firstFolder
  );
}

function updateStatusBar(
  state: "starting" | "running" | "stopped" | "disabled" | "missing",
  detail?: string
): void {
  if (!statusBarItem) {
    return;
  }
  switch (state) {
    case "starting":
      statusBarItem.text = "$(sync~spin) Blood LSP";
      statusBarItem.tooltip = detail ?? "Starting blood lsp language server...";
      break;
    case "running":
      statusBarItem.text = "$(check) Blood LSP";
      statusBarItem.tooltip = detail ?? "blood lsp active (click to restart)";
      break;
    case "disabled":
      statusBarItem.text = "$(circle-slash) Blood LSP";
      statusBarItem.tooltip = "blood lsp disabled in settings";
      break;
    case "missing":
      statusBarItem.text = "$(warning) Blood";
      statusBarItem.tooltip = "`blood` executable not found. Configure `blood.path`.";
      break;
    case "stopped":
      statusBarItem.text = "$(error) Blood LSP";
      statusBarItem.tooltip = detail ?? "blood lsp stopped (click to restart)";
      break;
  }
  statusBarItem.show();
}

async function promptMissingBlood(): Promise<void> {
  if (shownMissingNotice) {
    return;
  }
  shownMissingNotice = true;
  const choice = await vscode.window.showWarningMessage(
    "`blood` executable was not found. Configure `blood.path` or install Blood to enable LSP and CLI commands.",
    "Configure Path",
    "Install Guide"
  );
  if (choice === "Configure Path") {
    void vscode.commands.executeCommand("workbench.action.openSettings", "blood.path");
  } else if (choice === "Install Guide") {
    void vscode.env.openExternal(vscode.Uri.parse(INSTALL_URL));
  }
}

async function stopLanguageServer(): Promise<void> {
  if (client) {
    const prev = client;
    client = undefined;
    try {
      await prev.stop();
    } catch {
      // ignore stop errors on shutdown/restart
    }
  }
}

async function startLanguageServer(context: vscode.ExtensionContext): Promise<void> {
  await stopLanguageServer();

  const cfg = vscode.workspace.getConfiguration("blood");
  const lspEnabled = cfg.get<boolean>("lsp.enable", true);
  if (!lspEnabled) {
    updateStatusBar("disabled");
    return;
  }

  const bloodExe = findBloodExecutable();
  if (!bloodExe) {
    updateStatusBar("missing");
    outputChannel?.appendLine(
      "[blood] `blood` executable not found on PATH or default install location. Configure `blood.path`."
    );
    void promptMissingBlood();
    return;
  }

  const lspArgs = cfg.get<string[]>("lsp.args", ["lsp"]);
  const activeFile = vscode.window.activeTextEditor?.document.uri.fsPath;
  const workspaceRoot = resolveProjectRoot(activeFile);

  const serverOptions: ServerOptions = {
    command: bloodExe,
    args: lspArgs,
    options: workspaceRoot ? { cwd: workspaceRoot } : undefined,
  };

  const clientOptions: LanguageClientOptions = {
    documentSelector: [{ scheme: "file", language: "blood" }],
    synchronize: {
      fileEvents: [
        vscode.workspace.createFileSystemWatcher("**/*.blood"),
        vscode.workspace.createFileSystemWatcher("**/package.blood"),
        vscode.workspace.createFileSystemWatcher("**/workspace.blood"),
      ],
    },
    outputChannel,
    workspaceFolder: workspaceRoot
      ? vscode.workspace.getWorkspaceFolder(vscode.Uri.file(workspaceRoot))
      : undefined,
  };

  updateStatusBar("starting", `Starting: ${bloodExe} ${lspArgs.join(" ")}`);
  outputChannel?.appendLine(
    `[blood] Starting LSP: ${bloodExe} ${lspArgs.join(" ")}${workspaceRoot ? ` (cwd=${workspaceRoot})` : ""}`
  );

  const newClient = new LanguageClient(
    "bloodLsp",
    "Blood Language Server",
    serverOptions,
    clientOptions
  );

  context.subscriptions.push(
    newClient.onDidChangeState((e) => {
      if (e.newState === State.Running) {
        updateStatusBar("running", `blood lsp running (${bloodExe})`);
      } else if (e.newState === State.Stopped) {
        updateStatusBar("stopped", "blood lsp stopped. Click to restart.");
      }
    })
  );

  client = newClient;
  try {
    await newClient.start();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    outputChannel?.appendLine(`[blood] Failed to start blood lsp: ${msg}`);
    updateStatusBar("stopped", `Failed to start: ${msg}`);
    void vscode.window.showWarningMessage(`Could not start \`blood lsp\`: ${msg}`);
  }
}

function quoteShellArg(arg: string): string {
  if (process.platform === "win32") {
    return `'${arg.replace(/'/g, "''")}'`;
  }
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

function runBloodInTerminal(subArgs: string[], targetFile?: string): void {
  const bloodExe = findBloodExecutable();
  if (!bloodExe) {
    void vscode.window
      .showErrorMessage(
        "`blood` executable not found. Install Blood or configure `blood.path`.",
        "Configure Path",
        "Install Guide"
      )
      .then((choice) => {
        if (choice === "Configure Path") {
          void vscode.commands.executeCommand("workbench.action.openSettings", "blood.path");
        } else if (choice === "Install Guide") {
          void vscode.env.openExternal(vscode.Uri.parse(INSTALL_URL));
        }
      });
    return;
  }

  const cwd = resolveProjectRoot(targetFile);
  const terminalName = "Blood";
  let terminal = vscode.window.terminals.find((t) => t.name === terminalName);
  if (!terminal) {
    terminal = vscode.window.createTerminal({ name: terminalName, cwd });
  }
  terminal.show(true);

  const prefix =
    process.platform === "win32"
      ? `& ${quoteShellArg(bloodExe)}`
      : quoteShellArg(bloodExe);
  const cmd = [prefix, ...subArgs.map(quoteShellArg)].join(" ");

  if (cwd) {
    terminal.sendText(`cd ${quoteShellArg(cwd)}`);
  }
  terminal.sendText(cmd);
}

class BloodCodeLensProvider implements vscode.CodeLensProvider {
  private readonly emitter = new vscode.EventEmitter<void>();
  public readonly onDidChangeCodeLenses = this.emitter.event;

  public refresh(): void {
    this.emitter.fire();
  }

  public provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    if (!vscode.workspace.getConfiguration("blood").get<boolean>("codeLens.enable", true)) {
      return [];
    }

    const lenses: vscode.CodeLens[] = [];
    const testPattern = /^\s*test\s+"((?:\\.|[^"\\])+)"/;
    const mainPattern = /^\s*pub\s+fn\s+main\s*\(/;

    for (let line = 0; line < document.lineCount; line++) {
      const text = document.lineAt(line).text;
      const range = new vscode.Range(line, 0, line, 0);

      const testMatch = testPattern.exec(text);
      if (testMatch) {
        const testName = testMatch[1].replace(/\\"/g, '"');
        lenses.push(
          new vscode.CodeLens(range, {
            title: "$(play) Run test",
            command: "blood.runSingleTest",
            arguments: [document.uri.fsPath, testName],
          })
        );
        continue;
      }

      if (mainPattern.test(text)) {
        lenses.push(
          new vscode.CodeLens(range, {
            title: "$(play) Run main",
            command: "blood.run",
            arguments: [document.uri.fsPath],
          })
        );
      }
    }

    return lenses;
  }
}

interface BloodTaskDefinition extends vscode.TaskDefinition {
  command: string;
  args?: string[];
}

class BloodTaskProvider implements vscode.TaskProvider {
  public provideTasks(): vscode.Task[] {
    const folders = vscode.workspace.workspaceFolders;
    const bloodExe = findBloodExecutable() ?? "blood";
    if (!folders || folders.length === 0) {
      return [];
    }

    const tasks: vscode.Task[] = [];
    for (const folder of folders) {
      const root = resolveProjectRoot(path.join(folder.uri.fsPath, "package.blood"));
      const hasManifest =
        root !== undefined &&
        (fs.existsSync(path.join(root, "package.blood")) ||
          fs.existsSync(path.join(root, "workspace.blood")));
      if (!hasManifest || !root) {
        continue;
      }

      const defs: Array<{ label: string; command: string; args?: string[]; group?: vscode.TaskGroup }> = [
        { label: "check", command: "check", group: vscode.TaskGroup.Build },
        { label: "test", command: "test", group: vscode.TaskGroup.Test },
        { label: "run", command: "run" },
        { label: "build", command: "build", group: vscode.TaskGroup.Build },
        { label: "lint", command: "lint" },
        { label: "lint (fix)", command: "lint", args: ["--fix"] },
      ];

      for (const def of defs) {
        const taskDef: BloodTaskDefinition = {
          type: "blood",
          command: def.command,
          args: def.args,
        };
        const exec = new vscode.ProcessExecution(
          bloodExe,
          [def.command, ...(def.args ?? [])],
          { cwd: root }
        );
        const task = new vscode.Task(
          taskDef,
          folder,
          def.label,
          "blood",
          exec,
          "$blood"
        );
        if (def.group) {
          task.group = def.group;
        }
        tasks.push(task);
      }
    }

    return tasks;
  }

  public resolveTask(task: vscode.Task): vscode.Task | undefined {
    const def = task.definition as BloodTaskDefinition;
    if (!def.command) {
      return undefined;
    }
    const bloodExe = findBloodExecutable() ?? "blood";
    const folder = task.scope && typeof task.scope !== "number" ? task.scope : undefined;
    const cwd = folder ? resolveProjectRoot(path.join(folder.uri.fsPath, "package.blood")) : undefined;
    const exec = new vscode.ProcessExecution(
      bloodExe,
      [def.command, ...(def.args ?? [])],
      cwd ? { cwd } : undefined
    );
    return new vscode.Task(
      def,
      task.scope ?? vscode.TaskScope.Workspace,
      def.command,
      "blood",
      exec,
      "$blood"
    );
  }
}

async function saveBeforeRun(file?: string): Promise<boolean> {
  const root = file ? resolveProjectRoot(file) : undefined;
  const dirty = vscode.workspace.textDocuments.filter(
    (d) => 
      d.isDirty &&
      d.uri.scheme === "file" &&
      d.languageId === "blood" &&
      (root ? resolveProjectRoot(d.uri.fsPath) === root : d.uri.fsPath === file)
  );
  if (dirty.length === 0) {
    return true;
  }
  const config = vscode.workspace.getConfiguration("blood");
  let mode = config.get<string>("saveBeforeRun", "ask");

    if (mode === "ask") {
    const skip = "Don't save and run";
    const save = "Save and run";
    const skipAlways = "Don't save, run, and don't ask again";
    const saveAlways = "Save, run, and don't ask again";
    const choice = await vscode.window.showQuickPick(
      [skip, save, skipAlways, saveAlways],
      { placeHolder: "You have unsaved Blood files.", ignoreFocusOut: true }
    );
    if (!choice) {
      return false; // Cancel or Esc: don't run
    }
    mode = choice === save || choice === saveAlways ? "always" : "never";
    if (choice === skipAlways || choice === saveAlways) {
      await config.update("saveBeforeRun", mode, vscode.ConfigurationTarget.Global);
    }
  }

  if (mode === "always") {
    for (const doc of dirty) {
      if (!(await doc.save())) {
        return false;
      }
    }
  }
  return true;
}
  
export async function activate(context: vscode.ExtensionContext): Promise<void> {
  outputChannel = vscode.window.createOutputChannel("Blood Language Server");
  statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusBarItem.command = "blood.restartLsp";
  context.subscriptions.push(outputChannel, statusBarItem);

  const codeLensProvider = new BloodCodeLensProvider();
  const manifestWatcher = vscode.workspace.createFileSystemWatcher("**/{package,workspace}.blood");

  const scheduleRestartForManifest = () => {
    if (manifestRestartTimer) {
      clearTimeout(manifestRestartTimer);
    }
    manifestRestartTimer = setTimeout(() => {
      void startLanguageServer(context);
    }, 600);
  };

  manifestWatcher.onDidChange(scheduleRestartForManifest);
  manifestWatcher.onDidCreate(scheduleRestartForManifest);
  manifestWatcher.onDidDelete(scheduleRestartForManifest);

  context.subscriptions.push(
    manifestWatcher,
    vscode.languages.registerCodeLensProvider(
      { scheme: "file", language: "blood" },
      codeLensProvider
    ),
    vscode.tasks.registerTaskProvider("blood", new BloodTaskProvider()),
    vscode.commands.registerCommand("blood.check", () => {
      const file = vscode.window.activeTextEditor?.document.uri.fsPath;
      runBloodInTerminal(["check"], file);
    }),
    vscode.commands.registerCommand("blood.test", () => {
      const file = vscode.window.activeTextEditor?.document.uri.fsPath;
      runBloodInTerminal(["test"], file);
    }),
    vscode.commands.registerCommand("blood.testCurrentFile", () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        runBloodInTerminal(["test"]);
        return;
      }
      const filePath = editor.document.uri.fsPath;
      const root = resolveProjectRoot(filePath);
      const rel = root ? path.relative(root, filePath) : filePath;
      runBloodInTerminal(["test", rel], filePath);
    }),
    vscode.commands.registerCommand(
      "blood.runSingleTest",
      (filePath: string, testName: string) => {
        const root = resolveProjectRoot(filePath);
        const rel = root ? path.relative(root, filePath) : filePath;
        runBloodInTerminal(["test", rel, "-k", testName, "--exact"], filePath);
      }
    ),
    vscode.commands.registerCommand("blood.run", async (fileArg?: string) => {
      const file = fileArg ?? vscode.window.activeTextEditor?.document.uri.fsPath;
      if (!(await saveBeforeRun(file))) {
        return;
      }
      runBloodInTerminal(["run"], file);
    }),
    vscode.commands.registerCommand("blood.build", () => {
      const file = vscode.window.activeTextEditor?.document.uri.fsPath;
      runBloodInTerminal(["build"], file);
    }),
    vscode.commands.registerCommand("blood.lint", () => {
      const file = vscode.window.activeTextEditor?.document.uri.fsPath;
      runBloodInTerminal(["lint"], file);
    }),
    vscode.commands.registerCommand("blood.lintFix", () => {
      const file = vscode.window.activeTextEditor?.document.uri.fsPath;
      runBloodInTerminal(["lint", "--fix"], file);
    }),
    vscode.commands.registerCommand("blood.cachePrune", () => {
      const file = vscode.window.activeTextEditor?.document.uri.fsPath;
      runBloodInTerminal(["cache", "prune"], file);
    }),
    vscode.commands.registerCommand("blood.showVersion", () => {
      const file = vscode.window.activeTextEditor?.document.uri.fsPath;
      runBloodInTerminal(["--version"], file);
    }),
    vscode.commands.registerCommand("blood.guide", async () => {
      const topic = await vscode.window.showQuickPick(GUIDE_TOPICS, {
        placeHolder: "Choose a `blood guide` topic",
      });
      if (!topic) {
        return;
      }
      const file = vscode.window.activeTextEditor?.document.uri.fsPath;
      const args = topic === "overview" ? ["guide"] : ["guide", topic];
      runBloodInTerminal(args, file);
    }),
    vscode.commands.registerCommand("blood.openInstallDocs", () => {
      void vscode.env.openExternal(vscode.Uri.parse(INSTALL_URL));
    }),
    vscode.commands.registerCommand("blood.restartLsp", async () => {
      shownMissingNotice = false;
      await startLanguageServer(context);
    }),
    vscode.commands.registerCommand("blood.showOutput", () => {
      outputChannel?.show(true);
    }),
    vscode.workspace.onDidChangeConfiguration(async (e) => {
      if (e.affectsConfiguration("blood.codeLens.enable")) {
        codeLensProvider.refresh();
      }
      if (
        e.affectsConfiguration("blood.path") ||
        e.affectsConfiguration("blood.lsp.enable") ||
        e.affectsConfiguration("blood.lsp.args")
      ) {
        shownMissingNotice = false;
        await startLanguageServer(context);
      }
    })
  );

  await startLanguageServer(context);
}

export async function deactivate(): Promise<void> {
  if (manifestRestartTimer) {
    clearTimeout(manifestRestartTimer);
  }
  await stopLanguageServer();
}
