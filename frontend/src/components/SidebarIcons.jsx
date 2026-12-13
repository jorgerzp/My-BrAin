import { useId } from 'react'

/**
 * Iconos táctiles estilo squircle minimalista (crema, arena y espresso)
 * para las secciones del menú lateral.
 */
function SquircleBase({ variant = 'cream', size = 28, className = 'sidebar-squircle-svg', children }) {
  const uid = useId().replace(/:/g, '')
  const gradId = `sq-grad-${variant}-${uid}`
  const shadowId = `sq-sh-${uid}`

  const palette = {
    cream: {
      top: '#FAF5EC',
      bottom: '#E5DCCD',
      stroke: 'rgba(255, 255, 255, 0.85)',
      innerTop: 'rgba(255, 255, 255, 0.9)',
    },
    sand: {
      top: '#D4C0A1',
      bottom: '#B19978',
      stroke: 'rgba(247, 238, 224, 0.65)',
      innerTop: 'rgba(255, 248, 236, 0.55)',
    },
    dark: {
      top: '#2C2723',
      bottom: '#171411',
      stroke: 'rgba(255, 255, 255, 0.14)',
      innerTop: 'rgba(255, 255, 255, 0.12)',
    },
  }[variant]

  return (
    <svg
      viewBox="0 0 40 40"
      width={size}
      height={size}
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
    >
      <defs>
        <linearGradient id={gradId} x1="6" y1="3" x2="34" y2="38" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor={palette.top} />
          <stop offset="100%" stopColor={palette.bottom} />
        </linearGradient>
        <filter id={shadowId} x="-10%" y="-10%" width="120%" height="125%">
          <feDropShadow dx="0" dy="1.2" stdDeviation="1.1" floodColor="#2A2118" floodOpacity="0.18" />
        </filter>
      </defs>
      <rect
        x="2"
        y="2"
        width="36"
        height="36"
        rx="10"
        fill={`url(#${gradId})`}
        stroke={palette.stroke}
        strokeWidth="1"
        filter={`url(#${shadowId})`}
      />
      <rect
        x="3"
        y="3"
        width="34"
        height="34"
        rx="9"
        stroke={palette.innerTop}
        strokeWidth="0.75"
        opacity="0.7"
      />
      {children}
    </svg>
  )
}

export function MenuIconDashboard() {
  return (
    <SquircleBase variant="cream">
      <rect x="10.5" y="10.5" width="8.2" height="8.2" rx="2.4" fill="#FAF6EE" stroke="#CEC2B0" strokeWidth="0.9" />
      <rect x="21.3" y="10.5" width="8.2" height="8.2" rx="2.4" fill="#FAF6EE" stroke="#CEC2B0" strokeWidth="0.9" />
      <rect x="10.5" y="21.3" width="8.2" height="8.2" rx="2.4" fill="#C4AA85" />
      <rect x="21.3" y="21.3" width="8.2" height="8.2" rx="2.4" fill="#FAF6EE" stroke="#CEC2B0" strokeWidth="0.9" />
    </SquircleBase>
  )
}

export function MenuIconFinanzas() {
  return (
    <SquircleBase variant="sand">
      <rect x="9.5" y="12.5" width="21" height="15" rx="4" fill="#F8F3EA" />
      <rect x="21" y="17.2" width="9.5" height="5.6" rx="2" fill="#B69E7D" />
      <circle cx="24" cy="20" r="1.4" fill="#FAF6EE" />
    </SquircleBase>
  )
}

export function MenuIconEventos() {
  return (
    <SquircleBase variant="cream">
      <circle cx="20" cy="20" r="8.2" stroke="#D5C8B5" strokeWidth="3.2" />
      <path
        d="M20 11.8A8.2 8.2 0 1 1 12.6 23.6"
        stroke="#B89E7A"
        strokeWidth="3.2"
        strokeLinecap="round"
      />
      <circle cx="20" cy="20" r="2.2" fill="#B89E7A" />
    </SquircleBase>
  )
}

export function MenuIconAlimentacion() {
  return (
    <SquircleBase variant="cream">
      <path
        d="M14.5 28.5C17 23.5 19.8 18 24.5 12"
        stroke="#A48966"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
      <path
        d="M19.8 19.2C16.2 19.2 13.8 16.8 13.2 13.8C16.5 13.6 19.2 15.8 19.8 19.2Z"
        fill="#B99F7B"
      />
      <path
        d="M21.2 16.5C24.5 16.2 27.2 14 27.8 11C24.4 10.9 21.8 13.2 21.2 16.5Z"
        fill="#A48966"
      />
      <path
        d="M17.8 23.6C21.4 23.4 24.5 21.8 26.2 19C22.8 18.6 19.6 20.5 17.8 23.6Z"
        fill="#C4AC8A"
      />
    </SquircleBase>
  )
}

export function MenuIconAsistente() {
  return (
    <SquircleBase variant="sand">
      <path
        d="M11 14.5C11 12.57 12.57 11 14.5 11H25.5C27.43 11 29 12.57 29 14.5V22C29 23.93 27.43 25.5 25.5 25.5H19L14.2 29V25.5H14.5C12.57 25.5 11 23.93 11 22V14.5Z"
        fill="#FAF5EC"
      />
      <circle cx="16.5" cy="18.2" r="1.25" fill="#B59D7C" />
      <circle cx="20" cy="18.2" r="1.25" fill="#B59D7C" />
      <circle cx="23.5" cy="18.2" r="1.25" fill="#B59D7C" />
    </SquircleBase>
  )
}

export function MenuIconListaCompra() {
  return (
    <SquircleBase variant="dark">
      <path
        d="M15.8 15.5V13.8C15.8 11.48 17.68 9.6 20 9.6C22.32 9.6 24.2 11.48 24.2 13.8V15.5"
        stroke="#E9DFCF"
        strokeWidth="2"
        strokeLinecap="round"
      />
      <rect x="11.5" y="15" width="17" height="14.5" rx="3.4" fill="#B9A07D" />
      <rect x="16.5" y="18.2" width="7" height="2.2" rx="1.1" fill="#F5EFE4" />
    </SquircleBase>
  )
}

export function MenuIconInsights() {
  return (
    <SquircleBase variant="cream">
      <circle cx="20" cy="20" r="8.8" fill="#C4AB86" />
      <path d="M20 20V11.2A8.8 8.8 0 0 1 28.8 20H20Z" fill="#FAF5EC" />
      <path d="M20 20H28.8" stroke="#FAF5EC" strokeWidth="1.4" strokeLinecap="round" />
      <path d="M20 20V11.2" stroke="#FAF5EC" strokeWidth="1.4" strokeLinecap="round" />
    </SquircleBase>
  )
}

export function MenuIconTickets() {
  return (
    <SquircleBase variant="sand">
      <rect x="11.5" y="10.5" width="17" height="19" rx="3.6" fill="#FAF5EC" />
      <line x1="15" y1="15.5" x2="25" y2="15.5" stroke="#B69E7C" strokeWidth="2" strokeLinecap="round" />
      <line x1="15" y1="20" x2="25" y2="20" stroke="#CBB79B" strokeWidth="2" strokeLinecap="round" />
      <line x1="15" y1="24.5" x2="22" y2="24.5" stroke="#CBB79B" strokeWidth="2" strokeLinecap="round" />
    </SquircleBase>
  )
}

export function MenuIconPerfil() {
  return (
    <SquircleBase variant="cream">
      <rect x="11.5" y="11.5" width="17" height="17" rx="4.5" fill="#C6AE8A" />
      <circle cx="20" cy="17.3" r="2.8" fill="#FAF5EC" />
      <path
        d="M15.2 25.2C15.8 22.8 17.6 21.6 20 21.6C22.4 21.6 24.2 22.8 24.8 25.2"
        stroke="#FAF5EC"
        strokeWidth="2.1"
        strokeLinecap="round"
      />
    </SquircleBase>
  )
}

export function MenuIconLogout() {
  return (
    <SquircleBase variant="dark">
      <path
        d="M18 12.2H14.5C13.12 12.2 12 13.32 12 14.7V25.3C12 26.68 13.12 27.8 14.5 27.8H18"
        stroke="#C5AC87"
        strokeWidth="2.1"
        strokeLinecap="round"
      />
      <path
        d="M18.5 20H27.5M24.2 16.5L27.8 20L24.2 23.5"
        stroke="#F6F0E6"
        strokeWidth="2.1"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </SquircleBase>
  )
}

export const MENU_ICONS = {
  dashboard: MenuIconDashboard,
  finanzas: MenuIconFinanzas,
  eventos: MenuIconEventos,
  alimentacion: MenuIconAlimentacion,
  asistente: MenuIconAsistente,
  listaCompra: MenuIconListaCompra,
  insights: MenuIconInsights,
  tickets: MenuIconTickets,
  perfil: MenuIconPerfil,
  logout: MenuIconLogout,
}

export function FinIconIngresos({ size = 42 }) {
  return (
    <SquircleBase variant="cream" size={size} className="fin-squircle-svg">
      <path
        d="M11.5 25.5L17.2 19.8L21.2 22.8L28.5 14.5"
        stroke="#8C6E4B"
        strokeWidth="2.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M23.8 14.5H28.5V19.2"
        stroke="#8C6E4B"
        strokeWidth="2.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </SquircleBase>
  )
}

export function FinIconGastos({ size = 42 }) {
  return (
    <SquircleBase variant="sand" size={size} className="fin-squircle-svg">
      <path
        d="M11.5 14.5L17.2 20.2L21.2 17.2L28.5 25.5"
        stroke="#FAF5EC"
        strokeWidth="2.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M23.8 25.5H28.5V20.8"
        stroke="#FAF5EC"
        strokeWidth="2.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </SquircleBase>
  )
}

export function FinIconAhorro({ size = 42 }) {
  return (
    <SquircleBase variant="cream" size={size} className="fin-squircle-svg">
      <rect x="11" y="16" width="18" height="12.5" rx="4" fill="#C4AA85" />
      <rect x="16.5" y="18.6" width="7" height="1.8" rx="0.9" fill="#FAF5EC" />
      <circle cx="20" cy="12.4" r="2.3" fill="#B2946D" />
    </SquircleBase>
  )
}

export function FinIconBalance({ size = 42 }) {
  return (
    <SquircleBase variant="dark" size={size} className="fin-squircle-svg">
      <line x1="20" y1="11.5" x2="20" y2="27.5" stroke="#C5AC87" strokeWidth="2" strokeLinecap="round" />
      <line x1="12.5" y1="15.5" x2="27.5" y2="15.5" stroke="#F6F0E6" strokeWidth="2" strokeLinecap="round" />
      <path d="M12.5 15.5L10.5 21.5H14.5L12.5 15.5Z" fill="#C5AC87" />
      <path d="M27.5 15.5L25.5 21.5H29.5L27.5 15.5Z" fill="#C5AC87" />
      <line x1="15.5" y1="27.5" x2="24.5" y2="27.5" stroke="#F6F0E6" strokeWidth="2" strokeLinecap="round" />
    </SquircleBase>
  )
}
