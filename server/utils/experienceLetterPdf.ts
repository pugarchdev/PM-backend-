import { PDFDocument, StandardFonts, rgb, PDFFont, PDFPage } from 'pdf-lib';

export interface PdfEmbeddedImage {
  buffer: Buffer;
  mimeType: 'image/png' | 'image/jpeg';
}

export interface ExperienceLetterPdfRecord {
  employeeName: string;
  employeeId: string;
  designation: string;
  department: string;
  dateOfJoining: Date | string;
  lastWorkingDate?: Date | string | null;
  letterIssueDate?: Date | string | null;
  remarks?: string | null;
  signatureImage?: PdfEmbeddedImage | null;
  stampImage?: PdfEmbeddedImage | null;
}

function getBranding() {
  return {
    companyName: sanitizeWinAnsi(process.env.COMPANY_NAME || 'PugArch Technology Pvt. Ltd.'),
    companyAddress: sanitizeWinAnsi(process.env.COMPANY_ADDRESS || 'Nagpur, Maharashtra, India'),
    signatoryName: sanitizeWinAnsi(process.env.SIGNATORY_NAME || 'Authorized Signatory'),
    signatoryTitle: sanitizeWinAnsi(process.env.SIGNATORY_TITLE || 'Director of Operations'),
  };
}

/**
 * Sanitizes arbitrary strings into WinAnsi-safe (CP1252 / Latin-1) text so
 * pdf-lib StandardFonts never throw encoding errors on unexpected Unicode.
 */
export function sanitizeWinAnsi(input: string | null | undefined): string {
  if (!input) return '';
  return String(input)
    .replace(/[\u2018\u2019\u201A]/g, "'")
    .replace(/[\u201C\u201D\u201E]/g, '"')
    .replace(/[\u2013\u2014\u2212]/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/\u2022/g, '*')
    .replace(/\u20B9/g, 'INR ')
    .replace(/[\u00A0\u2000-\u200B\uFEFF]/g, ' ')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[^\x0A\x20-\x7E\xA0-\xFF]/g, '');
}

function formatDateReadable(value: Date | string | null | undefined): string {
  if (!value) return 'N/A';
  const dt = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(dt.getTime())) return 'N/A';
  return sanitizeWinAnsi(
    dt.toLocaleDateString('en-US', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    })
  );
}

function drawWrappedText(
  page: PDFPage,
  text: string,
  options: {
    x: number;
    y: number;
    maxWidth: number;
    font: PDFFont;
    size: number;
    lineHeight: number;
    color?: ReturnType<typeof rgb>;
  }
): number {
  const { x, maxWidth, font, size, lineHeight, color = rgb(0.12, 0.12, 0.14) } = options;
  let currentY = options.y;
  const paragraphs = sanitizeWinAnsi(text).split('\n');

  for (const para of paragraphs) {
    const trimmed = para.trim();
    if (!trimmed) {
      currentY -= lineHeight * 0.6;
      continue;
    }

    const words = trimmed.split(/\s+/);
    let line = '';

    for (const word of words) {
      const candidate = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
        line = candidate;
      } else {
        if (line) {
          page.drawText(line, { x, y: currentY, size, font, color });
          currentY -= lineHeight;
        }
        line = word;
      }
    }

    if (line) {
      page.drawText(line, { x, y: currentY, size, font, color });
      currentY -= lineHeight;
    }
  }

  return currentY;
}

/**
 * Generates a formal A4 Experience Letter PDF using pdf-lib.
 */
export async function generateExperienceLetterPdf(record: ExperienceLetterPdfRecord): Promise<Buffer> {
  const branding = getBranding();
  const pdfDoc = await PDFDocument.create();
  const page = pdfDoc.addPage([595.28, 841.89]); // A4
  const { width, height } = page.getSize();

  const fontRegular = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  const marginX = 56;
  const contentWidth = width - marginX * 2;
  const darkInk = rgb(0.1, 0.11, 0.14);
  const mutedInk = rgb(0.38, 0.41, 0.46);
  const accentColor = rgb(0.24, 0.27, 0.72);
  const borderColor = rgb(0.84, 0.85, 0.88);

  let y = height - 60;

  // Letterhead
  page.drawText(branding.companyName, {
    x: marginX,
    y,
    size: 18,
    font: fontBold,
    color: darkInk,
  });
  y -= 18;

  page.drawText(branding.companyAddress, {
    x: marginX,
    y,
    size: 10,
    font: fontRegular,
    color: mutedInk,
  });
  y -= 16;

  page.drawLine({
    start: { x: marginX, y },
    end: { x: width - marginX, y },
    thickness: 1.5,
    color: accentColor,
  });
  y -= 28;

  // Reference & Issue Date row
  const issueDateStr = formatDateReadable(record.letterIssueDate || new Date());
  const issueYear = new Date(record.letterIssueDate || Date.now()).getFullYear() || new Date().getFullYear();
  const safeEmpId = sanitizeWinAnsi(record.employeeId || 'EMP');
  const refText = `Ref: EXP/${safeEmpId}/${issueYear}`;

  page.drawText(refText, {
    x: marginX,
    y,
    size: 10,
    font: fontBold,
    color: darkInk,
  });

  const dateLabel = `Date: ${issueDateStr}`;
  const dateWidth = fontRegular.widthOfTextAtSize(dateLabel, 10);
  page.drawText(dateLabel, {
    x: width - marginX - dateWidth,
    y,
    size: 10,
    font: fontRegular,
    color: darkInk,
  });
  y -= 42;

  // Centered Heading
  const heading = 'TO WHOMSOEVER IT MAY CONCERN';
  const headingWidth = fontBold.widthOfTextAtSize(heading, 13);
  page.drawText(heading, {
    x: (width - headingWidth) / 2,
    y,
    size: 13,
    font: fontBold,
    color: darkInk,
  });
  page.drawLine({
    start: { x: (width - headingWidth) / 2, y: y - 3 },
    end: { x: (width + headingWidth) / 2, y: y - 3 },
    thickness: 1,
    color: darkInk,
  });
  y -= 38;

  const safeName = sanitizeWinAnsi(record.employeeName);
  const safeDesignation = sanitizeWinAnsi(record.designation);
  const safeDepartment = sanitizeWinAnsi(record.department);
  const dojStr = formatDateReadable(record.dateOfJoining);
  const lwdStr = record.lastWorkingDate ? formatDateReadable(record.lastWorkingDate) : null;

  const tenurePhrase = lwdStr
    ? `from ${dojStr} to ${lwdStr}.`
    : `since ${dojStr} and continues to be employed with the organization as of the date of this letter.`;

  const bodyParagraph1 =
    `This is to certify that ${safeName} (Employee ID: ${safeEmpId}) was employed with ` +
    `${branding.companyName} in the capacity of ${safeDesignation} within the ${safeDepartment} ` +
    `department, ${tenurePhrase}`;

  y = drawWrappedText(page, bodyParagraph1, {
    x: marginX,
    y,
    maxWidth: contentWidth,
    font: fontRegular,
    size: 11,
    lineHeight: 18,
    color: darkInk,
  });
  y -= 14;

  const bodyParagraph2 =
    `During their tenure with us, ${safeName} demonstrated professionalism, dedication, and ` +
    `strong competence in discharging their assigned responsibilities. Their conduct and ` +
    `performance were found to be satisfactory.`;

  y = drawWrappedText(page, bodyParagraph2, {
    x: marginX,
    y,
    maxWidth: contentWidth,
    font: fontRegular,
    size: 11,
    lineHeight: 18,
    color: darkInk,
  });
  y -= 14;

  if (record.remarks && sanitizeWinAnsi(record.remarks).trim()) {
    const remarksText = `Additional Remarks: ${sanitizeWinAnsi(record.remarks).trim()}`;
    y = drawWrappedText(page, remarksText, {
      x: marginX,
      y,
      maxWidth: contentWidth,
      font: fontRegular,
      size: 10.5,
      lineHeight: 17,
      color: mutedInk,
    });
    y -= 14;
  }

  const closingParagraph = `We wish ${safeName} every success in all future endeavors.`;
  y = drawWrappedText(page, closingParagraph, {
    x: marginX,
    y,
    maxWidth: contentWidth,
    font: fontRegular,
    size: 11,
    lineHeight: 18,
    color: darkInk,
  });

  // Signatory block
  y = Math.min(y - 44, 240);
  page.drawText(`For ${branding.companyName}`, {
    x: marginX,
    y,
    size: 11,
    font: fontBold,
    color: darkInk,
  });
  y -= 56;

  const sigLineY = y + 10;

  // Optional embedded Signature image (above signature line)
  if (record.signatureImage) {
    try {
      const sigImg =
        record.signatureImage.mimeType === 'image/png'
          ? await pdfDoc.embedPng(record.signatureImage.buffer)
          : await pdfDoc.embedJpg(record.signatureImage.buffer);
      const dims = sigImg.scaleToFit(150, 44);
      page.drawImage(sigImg, {
        x: marginX,
        y: sigLineY + 4,
        width: dims.width,
        height: dims.height,
      });
    } catch (err) {
      console.warn('[ExperienceLetterPdf] Failed to embed signature image:', err);
    }
  }

  // Optional embedded Company Stamp image (beside signatory block)
  if (record.stampImage) {
    try {
      const stampImg =
        record.stampImage.mimeType === 'image/png'
          ? await pdfDoc.embedPng(record.stampImage.buffer)
          : await pdfDoc.embedJpg(record.stampImage.buffer);
      const dims = stampImg.scaleToFit(95, 76);
      page.drawImage(stampImg, {
        x: marginX + 200,
        y: sigLineY - 24,
        width: dims.width,
        height: dims.height,
      });
    } catch (err) {
      console.warn('[ExperienceLetterPdf] Failed to embed stamp image:', err);
    }
  }

  page.drawLine({
    start: { x: marginX, y: sigLineY },
    end: { x: marginX + 180, y: sigLineY },
    thickness: 0.75,
    color: borderColor,
  });

  page.drawText(branding.signatoryName, {
    x: marginX,
    y: y - 4,
    size: 11,
    font: fontBold,
    color: darkInk,
  });
  page.drawText(branding.signatoryTitle, {
    x: marginX,
    y: y - 20,
    size: 10,
    font: fontRegular,
    color: mutedInk,
  });

  // Footer
  page.drawLine({
    start: { x: marginX, y: 58 },
    end: { x: width - marginX, y: 58 },
    thickness: 0.5,
    color: borderColor,
  });
  page.drawText(
    sanitizeWinAnsi(`${branding.companyName} | System-generated Experience Letter (${refText})`),
    {
      x: marginX,
      y: 42,
      size: 8.5,
      font: fontRegular,
      color: mutedInk,
    }
  );

  const bytes = await pdfDoc.save();
  return Buffer.from(bytes);
}
