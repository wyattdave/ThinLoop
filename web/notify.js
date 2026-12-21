import { spawn } from 'node:child_process';
import { copyFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { harnessHome } from '../core/trust.js';

const APP_ID = 'ThinLoop';
const FALLBACK_APP_ID = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe';

const STATUS_LABELS = {
  complete: 'Complete',
  question: 'Question',
  error: 'Error',
  'schedule-start': 'Scheduled prompt started'
};

export function escapeXml(sText) {
  return String(sText ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&apos;'
  }[c]));
}

export function toastXml({ title, body, iconPath }) {
  const sTitle = escapeXml(String(title ?? 'ThinLoop').slice(0, 120));
  const sBody = escapeXml(String(body ?? '').slice(0, 240));
  const sLogo = iconPath ? `<image placement="appLogoOverride" src="file:///${escapeXml(iconPath.replaceAll('\\', '/'))}"/>` : '';
  return `<toast><visual><binding template="ToastGeneric">${sLogo}<text>${sTitle}</text><text>${sBody}</text></binding></visual></toast>`;
}

export function notificationPayload(oEvent) {
  const sLabel = STATUS_LABELS[oEvent.kind] ?? 'Status update';
  const sProject = oEvent.project ? path.basename(oEvent.project) : '';
  const sTitle = sProject ? `${sLabel} · ${sProject}` : `ThinLoop · ${sLabel}`;
  const sDetail = oEvent.detail ? ` — ${oEvent.detail}` : '';
  const sChat = oEvent.title || 'Conversation';
  return {
    title: sTitle,
    body: `${sChat}${sDetail}`.slice(0, 240)
  };
}

function powerShellQuote(sText) {
  return `'${String(sText).replaceAll("'", "''")}'`;
}

export function buildToastScript({ xml, iconPath }) {
  const sIconSetup = iconPath
    ? `$reg = 'HKCU:\\Software\\Classes\\AppUserModelId\\${APP_ID}'; ` +
      `if (-not (Test-Path $reg)) { New-Item -Path $reg -Force | Out-Null }; ` +
      `Set-ItemProperty -Path $reg -Name 'DisplayName' -Value 'ThinLoop' -Force; ` +
      `Set-ItemProperty -Path $reg -Name 'IconUri' -Value ${powerShellQuote(iconPath)} -Force;`
    : '';
  return [
    "$ErrorActionPreference = 'Stop'",
    sIconSetup,
    '[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]',
    '[void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]',
    '$doc = New-Object Windows.Data.Xml.Dom.XmlDocument',
    `$doc.LoadXml(${powerShellQuote(xml)})`,
    '$toast = [Windows.UI.Notifications.ToastNotification]::new($doc)',
    `$appId = if (${iconPath ? '$true' : '$false'}) { '${APP_ID}' } else { '${FALLBACK_APP_ID}' }`,
    'try { [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast) } ' +
    `catch { [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('${FALLBACK_APP_ID}').Show($toast) }`
  ].filter(Boolean).join('; ');
}

export async function ensureNotificationIcon(sHome = harnessHome) {
  const sIconPath = path.join(sHome, 'thinloop.ico');
  try {
    await mkdir(sHome, { recursive: true });
    await copyFile(new URL('../assets/thinloop.ico', import.meta.url), sIconPath);
    return sIconPath;
  } catch {
    return '';
  }
}

export async function sendWindowsNotification(oEvent, { home = harnessHome, run } = {}) {
  if (process.platform !== 'win32') return false;
  const oPayload = notificationPayload(oEvent);
  const sIconPath = await ensureNotificationIcon(home);
  const sXml = toastXml({ ...oPayload, iconPath: sIconPath });
  const sScript = buildToastScript({ xml: sXml, iconPath: sIconPath });
  const sEncoded = Buffer.from(sScript, 'utf16le').toString('base64');
  const sExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const aArgs = ['-NoProfile', '-NonInteractive', '-EncodedCommand', sEncoded];
  if (run) {
    await run(sExe, aArgs, { payload: oPayload, xml: sXml, iconPath: sIconPath });
    return true;
  }
  return new Promise(resolve => {
    const oChild = spawn(sExe, aArgs, { windowsHide: true, stdio: 'ignore' });
    oChild.on('error', () => resolve(false));
    oChild.on('close', iCode => resolve(iCode === 0));
    oChild.unref();
  });
}
