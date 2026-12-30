import { open } from 'node:fs/promises';
import path from 'node:path';

const iScanBytes = 64 * 1024;
const iScanMs = 100;
const iMaxHighlights = 3;
const iHighlightBytes = 240;
const rDiagnostic = /\b(?:fatal|error|exception)\b(?:\s+[A-Z]+\d+)?\s*:|\b(?:error [A-Z]+\d+|command not found|permission denied|access is denied|no such file or directory)\b|\bnpm err!/i;

function clipHighlight(sLine, iMatch) {
  let sText = '';
  let iBytes = 0;
  let iStart = Math.max(0, iMatch - 48);
  if (/[\uDC00-\uDFFF]/.test(sLine[iStart])) iStart++;
  for (const sChar of sLine.slice(iStart)) {
    iBytes += Buffer.byteLength(sChar);
    if (iBytes > iHighlightBytes - 3) return `${sText}…`;
    sText += sChar;
  }
  return sText;
}

export async function scanShellHighlights(oResult) {
  const errorHighlights = [];
  const oSeen = new Set();
  const iDeadline = performance.now() + iScanMs;
  let iRemaining = iScanBytes;
  let oTimer;
  const expired = () => performance.now() >= iDeadline;
  const scan = async () => {
    let bPartial = false;
    for (const sStream of ['stderr', 'stdout']) {
      const { file, bytes } = oResult[`${sStream}Meta`];
      if (!bytes) continue;
      if (!iRemaining || expired() || errorHighlights.length >= iMaxHighlights) return true;
      const oFile = await open(path.join(oResult.jobDirectory, file), 'r');
      try {
        if (expired()) return true;
        const oBuffer = Buffer.allocUnsafe(Math.min(iRemaining, bytes));
        const { bytesRead } = await oFile.read(oBuffer, 0, oBuffer.length, 0);
        iRemaining -= bytesRead;
        if (expired()) return true;
        bPartial ||= bytesRead < bytes;
        const aLines = oBuffer.toString('utf8', 0, bytesRead).split('\n');
        if (bytesRead < bytes) aLines.pop(); // Don't match an incomplete boundary line.
        for (let i = 0; i < aLines.length; i++) {
          if (expired() || errorHighlights.length >= iMaxHighlights) return true;
          // Normalize only highlight text, never the preview or raw log.
          const sLine = aLines[i].replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x1F\x7F]/g, ' ').trim();
          const oMatch = rDiagnostic.exec(sLine);
          if (!oMatch) continue;
          const text = clipHighlight(sLine, oMatch.index);
          if (oSeen.has(text)) continue;
          oSeen.add(text);
          errorHighlights.push({ stream: sStream, line: i + 1, text });
        }
      } finally {
        await oFile.close();
      }
    }
    return bPartial;
  };
  // An in-flight filesystem operation cannot be cancelled; don't wait for it
  // beyond the scan budget. The scanner stops and closes its file when it returns.
  try {
    const highlightsPartial = await Promise.race([
      new Promise(resolve => { oTimer = setTimeout(() => resolve(true), iScanMs); }),
      scan().catch(() => true)
    ]);
    return { errorHighlights: [...errorHighlights], highlightsPartial };
  } finally {
    clearTimeout(oTimer);
  }
}
