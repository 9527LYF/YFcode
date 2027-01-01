const { app, BrowserWindow, Menu, dialog } = require("electron");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const repoRoot = path.resolve(__dirname, "../../..");
const serverEntry = path.join(repoRoot, "apps", "server", "src", "index.ts");

function resolveInitialProject() {
  const candidates = [process.env.YF_DESKTOP_PROJECT, process.env.INIT_CWD, process.cwd()];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      if (fs.statSync(candidate).isDirectory()) return path.resolve(candidate);
    } catch {
      // try next candidate
    }
  }
  return repoRoot;
}

function startWorkbenchServer(initialCwd) {
  return new Promise((resolve, reject) => {
    const nodeCommand = process.env.YF_NODE || "node";
    const child = spawn(
      nodeCommand,
      ["--import", "tsx", serverEntry, "--port", "0", "--host", "127.0.0.1", "--cwd", initialCwd],
      {
        cwd: repoRoot,
        env: { ...process.env, YF_DESKTOP_SMOKE: process.env.YF_DESKTOP_SMOKE },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    let stdoutBuffer = "";
    let stderrText = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error(`本地工作台服务启动超时。${stderrText.slice(-1500)}`));
    }, 25_000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdoutBuffer += chunk;
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop() ?? "";
      for (const line of lines) {
        const prefix = "YF_WORKBENCH_READY ";
        if (line.startsWith(prefix)) {
          try {
            const info = JSON.parse(line.slice(prefix.length));
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              resolve({ child, ...info });
            }
          } catch (error) {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              child.kill();
              reject(new Error(`无法解析工作台服务信息：${error.message}`));
            }
          }
        }
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderrText += chunk;
      if (process.env.YF_DESKTOP_DEBUG === "1") process.stderr.write(chunk);
    });
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`无法启动本地工作台服务（${nodeCommand}）：${error.message}`));
    });
    child.once("exit", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`本地工作台服务提前退出（code=${code}）。${stderrText.slice(-1500)}`));
    });
  });
}

async function createWindow() {
  const initialProject = resolveInitialProject();
  const serverInfo = await startWorkbenchServer(initialProject);
  let serverChild = serverInfo.child;

  Menu.setApplicationMenu(null);
  const win = new BrowserWindow({
    width: 1480,
    height: 940,
    minWidth: 1080,
    minHeight: 700,
    backgroundColor: "#070a12",
    title: "YFcode Workbench",
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.once("ready-to-show", () => win.show());

  const query = {
    api: serverInfo.url,
    token: serverInfo.token,
    project: initialProject,
  };
  const rendererUrl = process.env.ELECTRON_RENDERER_URL;
  if (rendererUrl) {
    const url = new URL(rendererUrl);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    await win.loadURL(url.toString());
  } else {
    const file = path.join(__dirname, "..", "dist", "renderer", "index.html");
    if (!fs.existsSync(file)) {
      throw new Error(`渲染页面尚未构建: ${file}（请先运行 pnpm --filter @yfcode/desktop build）`);
    }
    await win.loadFile(file, { query });
  }

  if (process.env.YF_DESKTOP_SMOKE === "1") {
    await new Promise((resolve) => setTimeout(resolve, 1200));
    try {
      const result = await win.webContents.executeJavaScript(
        "(() => ({ title: document.title, text: document.body.innerText.slice(0, 1800), buttons: document.querySelectorAll('button').length, hasBrand: document.body.innerText.includes('YFcode') }))()",
      );
      process.stdout.write(`YF_DESKTOP_SMOKE_RESULT ${JSON.stringify(result)}\n`);
    } catch (error) {
      process.stdout.write(`YF_DESKTOP_SMOKE_ERROR ${error instanceof Error ? error.message : String(error)}\n`);
    }
    win.destroy();
    if (serverChild) {
      serverChild.kill();
      serverChild = null;
    }
    app.quit();
  }

  win.on("closed", () => {
    if (serverChild) {
      serverChild.kill();
      serverChild = null;
    }
  });
  return win;
}

app.whenReady().then(async () => {
  try {
    await createWindow();
  } catch (error) {
    if (process.env.YF_DESKTOP_SMOKE === "1") {
      process.stdout.write(`YF_DESKTOP_SMOKE_ERROR ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
      app.quit();
      return;
    }
    dialog.showErrorBox("YFcode Workbench 启动失败", error instanceof Error ? error.message : String(error));
    app.quit();
  }
});

app.on("window-all-closed", () => {
  app.quit();
});
