import ExcelJS from 'exceljs';

export interface ExportableIssueAttachment {
  id: string;
  fileName: string;
  mimeType: string;
  fileType: string;
}

export interface ExportableIssue {
  id: string;
  title: string;
  detail: string;
  stepsToReproduce: string | null;
  state: string;
  severity: string;
  raisedAt: Date;
  closedAt: Date | null;
  reopenComment: string | null;
  project: { id: string; name: string } | null;
  subProject: { id: string; name: string; type: string } | null;
  raiser: { id: string; name: string } | null;
  assignee: { id: string; name: string } | null;
  attachments: ExportableIssueAttachment[];
}

/**
 * Protects against Excel formula injection (=, +, -, @) on user-authored text.
 */
export function sanitizeExcelCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const str = String(value);
  const trimmed = str.trimStart();
  if (trimmed.length > 0 && /^[=+\-@]/.test(trimmed)) {
    return `'${str}`;
  }
  return str;
}

export function resolveAttachmentAbsoluteUrl(
  issueId: string,
  attachmentIdOrUrl: string,
  baseUrl: string
): string {
  if (/^https?:\/\//i.test(attachmentIdOrUrl)) {
    return attachmentIdOrUrl;
  }
  const normalizedBase = baseUrl.replace(/\/+$/, '');
  if (attachmentIdOrUrl.startsWith('/')) {
    return `${normalizedBase}${attachmentIdOrUrl}`;
  }
  return `${normalizedBase}/api/issues/${encodeURIComponent(issueId)}/attachments/${encodeURIComponent(attachmentIdOrUrl)}`;
}

function classifyFileType(att: ExportableIssueAttachment): 'Image' | 'PDF' | 'File' {
  const mime = (att.mimeType || '').toLowerCase();
  const type = (att.fileType || '').toLowerCase();
  const name = (att.fileName || '').toLowerCase();
  if (mime.includes('pdf') || type === 'pdf' || name.endsWith('.pdf')) return 'PDF';
  if (
    mime.startsWith('image/') ||
    type === 'image' ||
    /\.(png|jpe?g|webp|gif|bmp)$/i.test(name)
  ) {
    return 'Image';
  }
  return 'File';
}

function formatExcelDate(dt: Date | string | null | undefined): string {
  if (!dt) return '—';
  const d = dt instanceof Date ? dt : new Date(dt);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toISOString().slice(0, 16).replace('T', ' ');
}

const BORDER_THIN: Partial<ExcelJS.Border> = {
  style: 'thin',
  color: { argb: 'FFE5D6C9' },
};

const CELL_BORDERS: Partial<ExcelJS.Borders> = {
  top: BORDER_THIN,
  bottom: BORDER_THIN,
  left: BORDER_THIN,
  right: BORDER_THIN,
};

function solidFill(argb: string): ExcelJS.Fill {
  return {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb },
  };
}

function styleHeaderRow(row: ExcelJS.Row, colCount: number, centeredCols: Set<number>) {
  row.height = 28;
  row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
    if (colNumber > colCount) return;
    cell.fill = solidFill('FF6A0D2A');
    cell.font = {
      bold: true,
      color: { argb: 'FFFFFFFF' },
      size: 11,
      name: 'Calibri',
    };
    cell.alignment = {
      vertical: 'middle',
      horizontal: centeredCols.has(colNumber) ? 'center' : 'left',
      wrapText: true,
    };
    cell.border = CELL_BORDERS;
  });
}

function styleBaseBodyRow(row: ExcelJS.Row, colCount: number, isOddRow: boolean, minHeight = 22) {
  if (!row.height || row.height < minHeight) {
    row.height = minHeight;
  }
  const zebraArgb = isOddRow ? 'FFFAF6F2' : 'FFFFFFFF';
  row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
    if (colNumber > colCount) return;
    cell.fill = solidFill(zebraArgb);
    cell.font = {
      size: 10,
      color: { argb: 'FF1F2937' },
      name: 'Calibri',
    };
    cell.alignment = {
      vertical: 'middle',
      horizontal: 'left',
    };
    cell.border = CELL_BORDERS;
  });
}

function getStatusStyle(status: string): { fillArgb: string; fontArgb: string } | null {
  const normalized = status.trim().toLowerCase();
  if (normalized === 'open' || normalized === 'active') {
    return { fillArgb: 'FFFFEDD5', fontArgb: 'FF9A3412' };
  }
  if (normalized === 'in progress' || normalized === 'in_progress') {
    return { fillArgb: 'FFDBEAFE', fontArgb: 'FF1E40AF' };
  }
  if (normalized === 'pending verification' || normalized === 'pending_verification') {
    return { fillArgb: 'FFE0E7FF', fontArgb: 'FF3730A3' };
  }
  if (normalized === 'resolved' || normalized === 'closed') {
    return { fillArgb: 'FFDCFCE7', fontArgb: 'FF166534' };
  }
  return null;
}

function getSeverityStyle(severity: string): { fillArgb: string; fontArgb: string } | null {
  const normalized = severity.trim().toLowerCase();
  if (normalized === 'critical') {
    return { fillArgb: 'FFFEE2E2', fontArgb: 'FF991B1B' };
  }
  if (normalized === 'major') {
    return { fillArgb: 'FFFEF3C7', fontArgb: 'FF92400E' };
  }
  if (normalized === 'minor') {
    return { fillArgb: 'FFE0F2FE', fontArgb: 'FF075985' };
  }
  return null;
}

export async function buildIssuesWorkbook(
  issues: ExportableIssue[],
  baseUrl: string
): Promise<ExcelJS.Workbook> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Project Management Workspace';
  workbook.created = new Date();

  // ─── Sheet 1: Issues ─────────────────────────────────────────────────────
  const issuesSheet = workbook.addWorksheet('Issues', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });

  issuesSheet.columns = [
    { header: 'Sr. No.', key: 'srNo', width: 8 },
    { header: 'Project', key: 'project', width: 26 },
    { header: 'Sub-Project', key: 'subProject', width: 20 },
    { header: 'Title', key: 'title', width: 34 },
    { header: 'Description', key: 'description', width: 48 },
    { header: 'Status', key: 'state', width: 15 },
    { header: 'Severity', key: 'severity', width: 14 },
    { header: 'Reported By', key: 'reporter', width: 22 },
    { header: 'Assigned To', key: 'assignee', width: 22 },
    { header: 'Created Date', key: 'raisedAt', width: 19 },
    { header: 'Resolved Date', key: 'closedAt', width: 19 },
    { header: 'Attachment Link', key: 'attachmentLink', width: 38 },
    { header: 'Attachment Count', key: 'attachmentCount', width: 16 },
  ];

  // Centered headers: Sr. No. (1), Status (6), Severity (7), Created Date (10), Resolved Date (11), Attachment Count (13)
  styleHeaderRow(issuesSheet.getRow(1), 13, new Set([1, 6, 7, 10, 11, 13]));
  issuesSheet.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: 1, column: 13 },
  };

  const allAttachmentRows: Array<{
    issueSrNo: number;
    projectName: string;
    issueTitle: string;
    fileType: 'Image' | 'PDF' | 'File';
    fileName: string;
    absoluteUrl: string;
  }> = [];

  issues.forEach((issue, index) => {
    const srNo = index + 1;
    const descriptionParts = [issue.detail];
    if (issue.stepsToReproduce) {
      descriptionParts.push(`Steps: ${issue.stepsToReproduce}`);
    }
    if (issue.reopenComment) {
      descriptionParts.push(`Reopen note: ${issue.reopenComment}`);
    }
    const combinedDescription = descriptionParts.filter(Boolean).join('\n');

    const row = issuesSheet.addRow({
      srNo,
      project: sanitizeExcelCell(issue.project?.name || 'Unknown Project'),
      subProject: sanitizeExcelCell(
        issue.subProject ? `${issue.subProject.name} (${issue.subProject.type})` : 'Project-wide'
      ),
      title: sanitizeExcelCell(issue.title),
      description: sanitizeExcelCell(combinedDescription),
      state: sanitizeExcelCell(issue.state),
      severity: sanitizeExcelCell(issue.severity),
      reporter: sanitizeExcelCell(issue.raiser?.name || 'Unknown'),
      assignee: sanitizeExcelCell(issue.assignee?.name || 'Unassigned'),
      raisedAt: formatExcelDate(issue.raisedAt),
      closedAt: formatExcelDate(issue.closedAt),
      attachmentLink: 'None',
      attachmentCount: issue.attachments.length,
    });

    const approxDescLines = combinedDescription
      .split('\n')
      .reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / 44)), 0);
    const approxTitleLines = Math.max(1, Math.ceil((issue.title || '').length / 30));
    const computedHeight = Math.max(22, Math.max(approxDescLines, approxTitleLines) * 15);
    row.height = computedHeight;

    styleBaseBodyRow(row, 13, index % 2 === 1, 22);

    // Sr. No.
    const srCell = row.getCell('srNo');
    srCell.alignment = { vertical: 'middle', horizontal: 'center' };
    srCell.font = { size: 10, bold: true, color: { argb: 'FF475569' }, name: 'Calibri' };

    // Wrapped text columns
    row.getCell('title').alignment = { vertical: 'middle', horizontal: 'left', wrapText: true };
    row.getCell('description').alignment = { vertical: 'middle', horizontal: 'left', wrapText: true };

    // Date columns
    row.getCell('raisedAt').alignment = { vertical: 'middle', horizontal: 'center' };
    row.getCell('closedAt').alignment = { vertical: 'middle', horizontal: 'center' };

    // Semantic Status cell
    const statusCell = row.getCell('state');
    statusCell.alignment = { vertical: 'middle', horizontal: 'center' };
    const statusStyle = getStatusStyle(issue.state || '');
    if (statusStyle) {
      statusCell.fill = solidFill(statusStyle.fillArgb);
      statusCell.font = { size: 10, bold: true, color: { argb: statusStyle.fontArgb }, name: 'Calibri' };
    }

    // Semantic Severity cell
    const severityCell = row.getCell('severity');
    severityCell.alignment = { vertical: 'middle', horizontal: 'center' };
    const severityStyle = getSeverityStyle(issue.severity || '');
    if (severityStyle) {
      severityCell.fill = solidFill(severityStyle.fillArgb);
      severityCell.font = { size: 10, bold: true, color: { argb: severityStyle.fontArgb }, name: 'Calibri' };
    }

    // Attachment Count cell
    const countCell = row.getCell('attachmentCount');
    countCell.alignment = { vertical: 'middle', horizontal: 'center' };
    countCell.font = {
      size: 10,
      bold: issue.attachments.length > 0,
      color: { argb: issue.attachments.length > 0 ? 'FF6A0D2A' : 'FF94A3B8' },
      name: 'Calibri',
    };

    // Attachment Link cell
    const linkCell = row.getCell('attachmentLink');
    if (issue.attachments.length === 0) {
      linkCell.value = 'None';
      linkCell.font = { color: { argb: 'FF94A3B8' }, italic: true, size: 10, name: 'Calibri' };
    } else {
      const primary = issue.attachments[0];
      const primaryUrl = resolveAttachmentAbsoluteUrl(issue.id, primary.id, baseUrl);
      const primaryKind = classifyFileType(primary);
      const label =
        issue.attachments.length === 1
          ? primaryKind === 'Image'
            ? `Open Image (${sanitizeExcelCell(primary.fileName)})`
            : primaryKind === 'PDF'
              ? `Open PDF (${sanitizeExcelCell(primary.fileName)})`
              : sanitizeExcelCell(primary.fileName)
          : `Open Primary (+${issue.attachments.length - 1} more — see Attachments tab)`;

      linkCell.value = {
        text: label,
        hyperlink: primaryUrl,
        tooltip: primaryUrl,
      };
      linkCell.fill = solidFill('FFEFF6FF');
      linkCell.font = {
        color: { argb: 'FF1D4ED8' },
        underline: true,
        size: 10,
        name: 'Calibri',
      };

      for (const att of issue.attachments) {
        allAttachmentRows.push({
          issueSrNo: srNo,
          projectName: issue.project?.name || 'Unknown Project',
          issueTitle: issue.title,
          fileType: classifyFileType(att),
          fileName: att.fileName,
          absoluteUrl: resolveAttachmentAbsoluteUrl(issue.id, att.id, baseUrl),
        });
      }
    }
  });

  // ─── Sheet 2: Attachments ────────────────────────────────────────────────
  const attachSheet = workbook.addWorksheet('Attachments', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });

  attachSheet.columns = [
    { header: 'Issue #', key: 'issueSrNo', width: 10 },
    { header: 'Project', key: 'project', width: 26 },
    { header: 'Issue Title', key: 'issueTitle', width: 34 },
    { header: 'File Type', key: 'fileType', width: 12 },
    { header: 'File Name', key: 'fileName', width: 34 },
    { header: 'Direct Link', key: 'directLink', width: 64 },
  ];

  // Centered headers: Issue # (1), File Type (4)
  styleHeaderRow(attachSheet.getRow(1), 6, new Set([1, 4]));
  attachSheet.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: 1, column: 6 },
  };

  if (allAttachmentRows.length === 0) {
    const emptyRow = attachSheet.addRow({
      issueSrNo: '—',
      project: '—',
      issueTitle: 'No attachments found for the exported issues.',
      fileType: '—',
      fileName: '—',
      directLink: '—',
    });
    styleBaseBodyRow(emptyRow, 6, false, 22);
    emptyRow.getCell('issueSrNo').alignment = { vertical: 'middle', horizontal: 'center' };
    emptyRow.getCell('fileType').alignment = { vertical: 'middle', horizontal: 'center' };
    emptyRow.getCell('issueTitle').font = { italic: true, color: { argb: 'FF94A3B8' }, size: 10, name: 'Calibri' };
  } else {
    allAttachmentRows.forEach((item, idx) => {
      const row = attachSheet.addRow({
        issueSrNo: item.issueSrNo,
        project: sanitizeExcelCell(item.projectName),
        issueTitle: sanitizeExcelCell(item.issueTitle),
        fileType: item.fileType,
        fileName: sanitizeExcelCell(item.fileName),
        directLink: {
          text: item.absoluteUrl,
          hyperlink: item.absoluteUrl,
          tooltip: item.absoluteUrl,
        },
      });
      const approxTitleLines = Math.max(1, Math.ceil((item.issueTitle || '').length / 30));
      row.height = Math.max(22, approxTitleLines * 15);
      styleBaseBodyRow(row, 6, idx % 2 === 1, 22);

      const srCell = row.getCell('issueSrNo');
      srCell.alignment = { vertical: 'middle', horizontal: 'center' };
      srCell.font = { size: 10, bold: true, color: { argb: 'FF475569' }, name: 'Calibri' };

      row.getCell('issueTitle').alignment = { vertical: 'middle', horizontal: 'left', wrapText: true };

      const typeCell = row.getCell('fileType');
      typeCell.alignment = { vertical: 'middle', horizontal: 'center' };
      if (item.fileType === 'Image') {
        typeCell.fill = solidFill('FFE0E7FF');
        typeCell.font = { size: 10, bold: true, color: { argb: 'FF3730A3' }, name: 'Calibri' };
      } else if (item.fileType === 'PDF') {
        typeCell.fill = solidFill('FFFFE4E6');
        typeCell.font = { size: 10, bold: true, color: { argb: 'FF9F1239' }, name: 'Calibri' };
      }

      const directLinkCell = row.getCell('directLink');
      directLinkCell.fill = solidFill('FFEFF6FF');
      directLinkCell.font = {
        color: { argb: 'FF1D4ED8' },
        underline: true,
        size: 10,
        name: 'Calibri',
      };
    });
  }

  return workbook;
}
