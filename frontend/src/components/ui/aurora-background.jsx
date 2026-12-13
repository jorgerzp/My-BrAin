import { cn } from '@/lib/utils'

/**
 * Canvas atmosférico estilo Apple (macOS Sonoma / visionOS Liquid Glass):
 * base #F5F5F7 en claro / #09090B en oscuro con gradientes radiales muy sutiles.
 */
export function AuroraBackground({
  className,
  children,
  showRadialGradient = true,
  ...props
}) {
  return (
    <div
      className={cn(
        'apple-bubble-canvas relative flex min-h-screen w-full flex-col items-stretch justify-start transition-[background]',
        className
      )}
      {...props}
    >
      {showRadialGradient && (
        <div className="pointer-events-none fixed inset-0 overflow-hidden" aria-hidden>
          <div className="apple-bubble-glow apple-bubble-glow--top" />
          <div className="apple-bubble-glow apple-bubble-glow--bottom" />
        </div>
      )}
      <div className="relative z-10 flex min-h-screen w-full flex-1 flex-col">{children}</div>
    </div>
  )
}
