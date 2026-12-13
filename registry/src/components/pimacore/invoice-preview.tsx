'use client'

import {
  type InvoiceTemplate,
  type InvoiceTheme,
  type InvoiceView,
  renderInvoice,
} from '@pimacore/invoice'
import { PrinterIcon } from 'lucide-react'
import * as React from 'react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

export interface InvoicePreviewProps extends Omit<React.ComponentProps<'div'>, 'children'> {
  /** From `invoiceView(document, options)`. */
  view: InvoiceView
  template?: InvoiceTemplate
  theme?: InvoiceTheme
  /** Show a print button (print or save as PDF). Default true. */
  printable?: boolean
  printLabel?: React.ReactNode
  /**
   * The width the page is laid out at, in CSS pixels. Narrower containers
   * scale the page down to fit, as a PDF viewer does. Default 820 (A4).
   */
  pageWidth?: number
}

/**
 * A document exactly as it prints, in an isolated frame so its styles and
 * yours never mix. The frame grows to fit the page.
 */
export function InvoicePreview({
  view,
  template,
  theme,
  printable = true,
  printLabel = 'Print',
  pageWidth = 820,
  className,
  ...props
}: InvoicePreviewProps) {
  const frame = React.useRef<HTMLIFrameElement>(null)
  const box = React.useRef<HTMLDivElement>(null)
  const [height, setHeight] = React.useState(1100)
  const [scale, setScale] = React.useState(1)

  React.useEffect(() => {
    const element = box.current
    if (!element || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setScale(Math.min(1, entry.contentRect.width / pageWidth))
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [pageWidth])
  const html = React.useMemo(
    () =>
      renderInvoice(view, {
        ...(template ? { template } : {}),
        ...(theme ? { theme } : {}),
      }),
    [view, template, theme],
  )

  const fit = React.useCallback(() => {
    const body = frame.current?.contentDocument?.body
    if (body) setHeight(Math.max(body.scrollHeight, 400))
  }, [])

  return (
    <div data-slot="invoice-preview" className={cn('grid gap-2', className)} {...props}>
      {printable ? (
        <div className="flex justify-end">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => frame.current?.contentWindow?.print()}
          >
            <PrinterIcon />
            {printLabel}
          </Button>
        </div>
      ) : null}
      <div ref={box} className="w-full overflow-hidden" style={{ height: height * scale }}>
        <iframe
          ref={frame}
          title={`${view.title} ${view.number}`}
          srcDoc={html}
          onLoad={fit}
          sandbox="allow-same-origin allow-modals"
          className="origin-top-left rounded-lg border bg-white shadow-sm"
          style={{ width: pageWidth, height, transform: `scale(${scale})` }}
        />
      </div>
    </div>
  )
}
