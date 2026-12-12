import jsPDF from 'jspdf';
import html2canvas from 'html2canvas';

const GENERIC_PDF_FILENAME = 'notewise-study-notes';

/**
 * Derives a safe, slugified PDF filename from a recording title with "-notes.pdf" suffix,
 * falling back to a generic Notewise filename if the title is empty or unsafe.
 */
export function buildPdfFilename(title?: string | null): string {
  const slug = String(title || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

  if (!slug) {
    return `${GENERIC_PDF_FILENAME}.pdf`;
  }
  return `${slug}-notes.pdf`;
}

async function appendElementToPdf(
  pdf: jsPDF,
  target: HTMLElement,
  addLeadingPageBreak: boolean
): Promise<void> {
  const canvas = await html2canvas(target, {
    scale: 2,
    useCORS: true,
    backgroundColor: '#ffffff',
    logging: false,
  });

  const imgData = canvas.toDataURL('image/png');
  const pageWidth = pdf.internal.pageSize.getWidth();
  const pageHeight = pdf.internal.pageSize.getHeight();
  const margin = 10;
  const usableWidth = pageWidth - margin * 2;
  const imgHeight = (canvas.height * usableWidth) / canvas.width;

  if (addLeadingPageBreak) {
    pdf.addPage();
  }

  let heightLeft = imgHeight;
  let position = margin;

  pdf.addImage(imgData, 'PNG', margin, position, usableWidth, imgHeight);
  heightLeft -= pageHeight - margin * 2;

  while (heightLeft > 0) {
    position = heightLeft - imgHeight + margin;
    pdf.addPage();
    pdf.addImage(imgData, 'PNG', margin, position, usableWidth, imgHeight);
    heightLeft -= pageHeight - margin * 2;
  }
}

/**
 * Exports a prepared DOM element (such as PdfPrintableSheet) into a multi-page A4 PDF
 * using html2canvas + jsPDF, starting distinct [data-pdf-section] blocks on fresh pages.
 */
export async function exportElementToPdf(
  element: HTMLElement,
  fileNameBase?: string | null
): Promise<void> {
  const pdf = new jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4',
  });

  const sections = Array.from(element.querySelectorAll<HTMLElement>('[data-pdf-section]'));
  const targets = sections.length > 0 ? sections : [element];

  for (let i = 0; i < targets.length; i++) {
    await appendElementToPdf(pdf, targets[i], i > 0);
  }

  pdf.save(buildPdfFilename(fileNameBase));
}
