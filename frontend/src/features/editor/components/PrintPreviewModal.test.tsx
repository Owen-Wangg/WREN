import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { PrintPreviewModal } from './PrintPreviewModal';

describe('PrintPreviewModal', () => {
  const buildPages = vi.fn(async () => [
    'data:image/jpeg;base64,AAAA',
    'data:image/jpeg;base64,BBBB',
  ]);

  beforeEach(() => {
    buildPages.mockClear();
  });

  it('is not in the document when closed', () => {
    render(
      <PrintPreviewModal
        open={false}
        onOpenChange={() => undefined}
        documentTitle="Essay"
        subtitle="US Letter · not editable"
        buildPages={buildPages}
      />,
    );
    expect(screen.queryByText('Print preview')).toBeNull();
    expect(buildPages).not.toHaveBeenCalled();
  });

  it('shows a loading state then one image per page when opened', async () => {
    render(
      <PrintPreviewModal
        open={true}
        onOpenChange={() => undefined}
        documentTitle="Essay"
        subtitle="US Letter · with AI Debrief · not editable"
        buildPages={buildPages}
      />,
    );
    expect(screen.getByRole('dialog', { name: 'Print preview' })).toBeInTheDocument();
    expect(screen.getByText(/with AI Debrief/)).toBeInTheDocument();
    const first = await screen.findByAltText('Page 1 of 2');
    expect(first).toHaveAttribute('src', 'data:image/jpeg;base64,AAAA');
    expect(screen.getByAltText('Page 2 of 2')).toHaveAttribute(
      'src',
      'data:image/jpeg;base64,BBBB',
    );
    expect(document.querySelector('iframe')).toBeNull();
    expect(buildPages).toHaveBeenCalledTimes(1);
  });

  it('shows the error when building pages fails', async () => {
    const failing = vi.fn(async (): Promise<string[]> => {
      throw new Error('Could not build a print preview.');
    });
    render(
      <PrintPreviewModal
        open={true}
        onOpenChange={() => undefined}
        documentTitle="Essay"
        subtitle="US Letter · not editable"
        buildPages={failing}
      />,
    );
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not build a print preview.');
  });
});
