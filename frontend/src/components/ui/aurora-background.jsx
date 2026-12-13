import { cn } from '@/lib/utils'

/**
 * Fondo minimalista dinámico estilo Apple / Liquid Glass:
 * mallas orgánicas suaves en movimiento lento + anillos geométricos sutiles
 * visibles a través de las superficies translúcidas.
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
      <div className="apple-bg-stage pointer-events-none fixed inset-0 overflow-hidden" aria-hidden>
        {/* Retícula de puntos minimalista muy sutil */}
        <div className="apple-bg-dots" />

        {/* Orbes orgánicos en movimiento lento */}
        <div className="apple-bg-orb apple-bg-orb--1" />
        <div className="apple-bg-orb apple-bg-orb--2" />
        <div className="apple-bg-orb apple-bg-orb--3" />
        <div className="apple-bg-orb apple-bg-orb--4" />

        {/* Anillos arquitectónicos minimalistas con rotación lenta */}
        {showRadialGradient && (
          <>
            <div className="apple-bg-ring apple-bg-ring--outer" />
            <div className="apple-bg-ring apple-bg-ring--inner" />
          </>
        )}
      </div>

      <div className="relative z-10 flex min-h-screen w-full flex-1 flex-col">{children}</div>
    </div>
  )
}
