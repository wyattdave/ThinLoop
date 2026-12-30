import { open } from 'node:fs/promises';
import path from 'node:path';
import { scanShellHighlights } from './shell-highlights.js';

export const iPreviewBytes = 6144;
export const iPreviewLines = 80;
export const iShellResultBytes = 8192;
const sOmitted = '[... preview truncated; see saved log ...]';
const oLogs = { stdout: 'stdout.txt', stderr: 'stderr.txt' };

function decodeSlice(oBuffer, bTail) {
  let iStart = 0;
  let iEnd = oBuffer.length;
  if (bTail) {
    while (iStart < iEnd && (oBuffer[iStart] & 0xC0) === 0x80) iStart++;
  } else {
    let i = iEnd - 1;
    while (i >= 0 && (oBuffer[i] & 0xC0) === 0x80) i--;
    if (i >= 0) {
      const b = oBuffer[i];
      const iWidth = b < 0x80 ? 1 : b < 0xE0 ? 2 : b < 0xF0 ? 3 : 4;
      if (iEnd - i < iWidth) iEnd = i;
    }
  }
  return oBuffer.toString('utf8', iStart, iEnd);
}

function splitBudget(iLimit) {
  const iHead = Math.ceil(iLimit * 2 / 3);
  return [iHead, iLimit - iHead];
}

function lines(sText) {
  return sText.split(/(?<=\n)/);
}

function headTail(oHead, oTail, iBytes, aLines) {
  const [iHeadBytes, iTailBytes] = splitBudget(Math.max(0, iBytes - sOmitted.length - 2));
  // Decode cuts on UTF-8 boundaries; a tail line may still start mid-line.
  const sHead = lines(decodeSlice(oHead.subarray(0, iHeadBytes), false)).slice(0, aLines[0]).join('');
  const sTail = iTailBytes ? lines(decodeSlice(oTail.subarray(-iTailBytes), true)).slice(-aLines[1]).join('') : '';
  return `${sHead}${sHead && !sHead.endsWith('\n') ? '\n' : ''}${sOmitted}${sTail ? `\n${sTail}` : ''}`;
}

function limitPreview(sText, iBytes = iPreviewBytes) {
  const oBuffer = Buffer.from(sText);
  if (oBuffer.length <= iBytes && lines(sText).length <= iPreviewLines) return sText;
  const iMarker = sText.indexOf(sOmitted);
  const oHead = iMarker < 0 ? oBuffer : Buffer.from(sText.slice(0, iMarker).replace(/\n$/, ''));
  const oTail = iMarker < 0 ? oBuffer : Buffer.from(sText.slice(iMarker + sOmitted.length).replace(/^\n/, ''));
  return headTail(oHead, oTail, iBytes, splitBudget(iPreviewLines - 1));
}

async function readSlice(oFile, iLength, iPosition) {
  const oBuffer = Buffer.allocUnsafe(iLength);
  let iRead = 0;
  while (iRead < iLength) {
    const { bytesRead } = await oFile.read(oBuffer, iRead, iLength - iRead, iPosition + iRead);
    if (!bytesRead) break;
    iRead += bytesRead;
  }
  return oBuffer.subarray(0, iRead);
}

async function streamPreview(sFile) {
  const oFile = await open(sFile, 'r');
  try {
    const { size } = await oFile.stat();
    let text;
    let truncated;
    if (size <= iPreviewBytes) {
      const sFull = (await readSlice(oFile, size, 0)).toString('utf8');
      text = limitPreview(sFull);
      truncated = text !== sFull;
    } else {
      const [iHead, iTail] = splitBudget(iPreviewBytes - sOmitted.length - 2);
      const [oHead, oTail] = await Promise.all([readSlice(oFile, iHead, 0), readSlice(oFile, iTail, size - iTail)]);
      text = headTail(oHead, oTail, iPreviewBytes, splitBudget(iPreviewLines - 1));
      truncated = true;
    }
    return { text, metadata: { file: path.basename(sFile), bytes: size, truncated } };
  } finally {
    await oFile.close();
  }
}

export async function preview(sFile) {
  return (await streamPreview(sFile)).text;
}

export async function formatShellResult(jobDirectory, { exitCode, timedOut, durationMs, stopped, error, terminationFailed, signal }) {
  const [oOut, oErr] = await Promise.all(Object.values(oLogs).map(sFile => streamPreview(path.join(jobDirectory, sFile))));
  const oResult = { jobDirectory, exitCode, timedOut, ...(Number.isFinite(durationMs) && { durationMs }),
    ...(stopped && { stopped }), ...(error && { error }), ...(terminationFailed && { terminationFailed }),
    ...(signal && { signal }), stdout: oOut.text, stderr: oErr.text,
    stdoutMeta: oOut.metadata, stderrMeta: oErr.metadata };
  if (failed(oResult)) {
    const oPreview = oOut.metadata.truncated || oErr.metadata.truncated ? oResult : JSON.parse(serializeShellResult(oResult));
    if (oPreview.stdoutMeta.truncated || oPreview.stderrMeta.truncated) Object.assign(oResult, await scanShellHighlights(oResult));
  }
  return oResult;
}

function failed(oResult) {
  return oResult.exitCode !== 0 || oResult.timedOut || oResult.stopped || oResult.error;
}

export function parseShellResult(sContent) {
  if (typeof sContent !== 'string' || !sContent.startsWith('{')) return;
  try {
    const oResult = JSON.parse(sContent);
    if (typeof oResult?.jobDirectory === 'string' && (oResult.exitCode === null || Number.isInteger(oResult.exitCode)) &&
        typeof oResult.timedOut === 'boolean' && typeof oResult.stdout === 'string' && typeof oResult.stderr === 'string') return oResult;
  } catch { /* Not a shell result. */ }
}

// Charge for JSON escapes both in the result and when it is sent as message content.
function wireBytes(sContent) {
  return Buffer.byteLength(JSON.stringify(sContent));
}

function fieldBytes(sText) {
  return wireBytes(JSON.stringify(sText)) - wireBytes(JSON.stringify(''));
}

function fitField(sText, iBudget) {
  if (fieldBytes(sText) <= iBudget) return sText;
  let iLow = sOmitted.length + 2;
  let iHigh = Math.min(iPreviewBytes, iBudget);
  let sBest = fieldBytes(sOmitted) <= iBudget ? sOmitted : '';
  while (iLow <= iHigh) {
    const iMid = Math.floor((iLow + iHigh) / 2);
    const sNext = limitPreview(sText, iMid);
    if (fieldBytes(sNext) <= iBudget) {
      sBest = sNext;
      iLow = iMid + 1;
    } else iHigh = iMid - 1;
  }
  return sBest;
}

export function serializeShellResult(oResult) {
  // Detached launches contain no previews; keep the existing response contract.
  if (oResult.background) return JSON.stringify(oResult);
  const oNext = { ...oResult };
  const aStreams = ['stdout', 'stderr'].filter(sStream => typeof oNext[sStream] === 'string');
  const setPreview = (sStream, sText, bClipped) => {
    oNext[sStream] = sText;
    if (bClipped) {
      const sMeta = `${sStream}Meta`;
      oNext[sMeta] = { file: oLogs[sStream], ...oNext[sMeta], truncated: true };
    }
  };
  for (const sStream of aStreams) {
    const sText = limitPreview(oNext[sStream]);
    setPreview(sStream, sText, sText !== oNext[sStream]);
  }
  if (oNext.error) oNext.error = fitField(oNext.error, 1024);
  const sContent = JSON.stringify(oNext);
  if (wireBytes(sContent) <= iShellResultBytes) return sContent;
  const oPreviews = { ...oNext };
  // Reserve space for truncation metadata before dividing the remaining bytes.
  for (const sStream of aStreams) setPreview(sStream, '', true);
  if (wireBytes(JSON.stringify(oNext)) > iShellResultBytes - 1024 && oNext.jobDirectory) {
    oNext.jobDirectory = `jobs/${path.basename(oNext.jobDirectory)}`;
  }
  const iAvailable = iShellResultBytes - wireBytes(JSON.stringify(oNext)) - aStreams.length;
  const bFailed = failed(oNext);
  const iOut = fieldBytes(oPreviews.stdout ?? '');
  const iErr = fieldBytes(oPreviews.stderr ?? '');
  const iOutBudget = Math.min(iOut, Math.max(iAvailable - iErr, Math.floor(iAvailable * (bFailed ? 0.25 : 0.5))));
  const iErrBudget = Math.min(iErr, iAvailable - iOutBudget);
  for (const sStream of aStreams) {
    const sText = fitField(oPreviews[sStream], sStream === 'stdout' ? iAvailable - iErrBudget : iErrBudget);
    const sMeta = `${sStream}Meta`;
    if (sText === oPreviews[sStream]) {
      if (oPreviews[sMeta]) oNext[sMeta] = oPreviews[sMeta];
      else delete oNext[sMeta];
    }
    oNext[sStream] = sText;
  }
  return JSON.stringify(oNext);
}

export function isWorkbenchShellOutput(oMessage, oPrevious) {
  return oMessage.role === 'assistant' && !oMessage.tool_calls?.length &&
    (oMessage.shellOutput === true || (oPrevious?.role === 'user' && oPrevious.content?.trimStart?.().startsWith('!')));
}

// Budget old and edited transcript results too, without touching the transcript.
export function boundShellMessages(aMessages) {
  const oShellCalls = new Set(aMessages.flatMap(oMessage => (oMessage.tool_calls ?? [])
    .filter(oCall => oCall?.function?.name === 'shell').map(oCall => oCall.id)));
  return aMessages.map((oMessage, iIndex) => {
    if (!(oMessage.role === 'tool' && oShellCalls.has(oMessage.tool_call_id)) &&
        !isWorkbenchShellOutput(oMessage, aMessages[iIndex - 1])) return oMessage;
    const oResult = parseShellResult(oMessage.content);
    return oResult ? { ...oMessage, content: serializeShellResult(oResult) } : oMessage;
  });
}
