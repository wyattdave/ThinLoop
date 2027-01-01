// Match the subject shown in the mailbox, not the prompt body or later title lines.
export function matchesArchiveCleanup(row, { project, before, keyword }) {
  return row.archived && (!project || row.project === project) &&
    (!before || (row.updated || row.created) < before) &&
    (!keyword || row.title.split(/\r?\n/, 1)[0].toLowerCase().includes(keyword));
}
