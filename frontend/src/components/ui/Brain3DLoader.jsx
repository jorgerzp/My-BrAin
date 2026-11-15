import { useRef, useMemo, useState, useEffect } from 'react'
import { Canvas, useFrame } from '@react-three/fiber'
import * as THREE from 'three'

// Generador de partículas sinápticas en un halo esférico
function generateSynapticParticles(count = 420) {
  const positions = new Float32Array(count * 3)
  const colors = new Float32Array(count * 3)
  const sizes = new Float32Array(count)

  const colorA = new THREE.Color('#38bdf8') // Cyan eléctrico
  const colorB = new THREE.Color('#818cf8') // Índigo suave
  const colorC = new THREE.Color('#c084fc') // Púrpura neón

  for (let i = 0; i < count; i++) {
    // Coordenadas esféricas con distribución uniforme
    const theta = Math.random() * Math.PI * 2
    const phi = Math.acos(Math.random() * 2 - 1)
    const radius = 1.35 + Math.random() * 1.45

    positions[i * 3] = radius * Math.sin(phi) * Math.cos(theta)
    positions[i * 3 + 1] = radius * Math.sin(phi) * Math.sin(theta)
    positions[i * 3 + 2] = radius * Math.cos(phi)

    // Mezcla de colores neón
    const ratio = Math.random()
    const c = ratio < 0.45 ? colorA : ratio < 0.8 ? colorB : colorC
    colors[i * 3] = c.r
    colors[i * 3 + 1] = c.g
    colors[i * 3 + 2] = c.b

    sizes[i] = 0.035 + Math.random() * 0.04
  }

  return { positions, colors, sizes }
}

// Escena 3D: Núcleo Neural, Anillos Giroscópicos y Partículas
function NeuralCoreScene() {
  const rootGroupRef = useRef(null)
  const innerCoreRef = useRef(null)
  const wireframeRef = useRef(null)
  const outerCageRef = useRef(null)
  const ring1Ref = useRef(null)
  const ring2Ref = useRef(null)
  const ring3Ref = useRef(null)
  const bead1Ref = useRef(null)
  const bead2Ref = useRef(null)
  const particlesRef = useRef(null)

  const { positions, colors } = useMemo(() => generateSynapticParticles(420), [])

  useFrame((state, delta) => {
    const t = state.clock.elapsedTime
    const { pointer } = state

    // Parallax suave al mover el ratón
    if (rootGroupRef.current) {
      rootGroupRef.current.rotation.y = THREE.MathUtils.lerp(
        rootGroupRef.current.rotation.y,
        pointer.x * 0.4 + t * 0.12,
        0.05
      )
      rootGroupRef.current.rotation.x = THREE.MathUtils.lerp(
        rootGroupRef.current.rotation.x,
        -pointer.y * 0.35 + Math.sin(t * 0.8) * 0.08,
        0.05
      )
    }

    // Respiración y rotación del núcleo interior
    if (innerCoreRef.current) {
      const breath = 1 + Math.sin(t * 2.4) * 0.06
      innerCoreRef.current.scale.set(breath, breath, breath)
      innerCoreRef.current.rotation.y += delta * 0.35
      innerCoreRef.current.rotation.x += delta * 0.2
    }

    // Rotación del icosaedro medio
    if (wireframeRef.current) {
      wireframeRef.current.rotation.y -= delta * 0.55
      wireframeRef.current.rotation.z += delta * 0.3
      const pulse = 1 + Math.cos(t * 2.2) * 0.04
      wireframeRef.current.scale.set(pulse, pulse, pulse)
    }

    // Jaula exterior
    if (outerCageRef.current) {
      outerCageRef.current.rotation.x += delta * 0.25
      outerCageRef.current.rotation.y -= delta * 0.35
    }

    // Anillo giroscópico 1 (Cyan)
    if (ring1Ref.current) {
      ring1Ref.current.rotation.x += delta * 0.75
      ring1Ref.current.rotation.y += delta * 0.95
    }
    // Satélite en anillo 1
    if (bead1Ref.current) {
      const angle = t * 2.2
      const r = 1.7
      bead1Ref.current.position.set(Math.cos(angle) * r, Math.sin(angle) * r, 0)
    }

    // Anillo giroscópico 2 (Índigo)
    if (ring2Ref.current) {
      ring2Ref.current.rotation.y -= delta * 0.85
      ring2Ref.current.rotation.z += delta * 0.65
    }
    // Satélite en anillo 2
    if (bead2Ref.current) {
      const angle = -t * 1.8
      const r = 2.05
      bead2Ref.current.position.set(Math.cos(angle) * r, 0, Math.sin(angle) * r)
    }

    // Anillo 3 (Ecuatorial suave)
    if (ring3Ref.current) {
      ring3Ref.current.rotation.x = Math.sin(t * 0.7) * 0.25
      ring3Ref.current.rotation.z += delta * 0.4
    }

    // Nube de partículas flotantes
    if (particlesRef.current) {
      particlesRef.current.rotation.y += delta * 0.15
      particlesRef.current.rotation.x = Math.sin(t * 0.5) * 0.1
    }
  })

  return (
    <group ref={rootGroupRef}>
      {/* Iluminación puntual con colores MybrAIn */}
      <ambientLight intensity={0.7} />
      <pointLight position={[3, 4, 3]} intensity={2.8} color="#38bdf8" />
      <pointLight position={[-3, -3, 2]} intensity={2.2} color="#818cf8" />
      <pointLight position={[0, -3, -2]} intensity={1.6} color="#c084fc" />

      {/* 1. Núcleo central brillante (IA Sphere) */}
      <mesh ref={innerCoreRef}>
        <sphereGeometry args={[0.72, 32, 32]} />
        <meshStandardMaterial
          color="#0284c7"
          emissive="#00b4d8"
          emissiveIntensity={0.8}
          roughness={0.12}
          metalness={0.9}
        />
      </mesh>

      {/* 2. Red neuronal icosaédrica intermedia */}
      <mesh ref={wireframeRef}>
        <icosahedronGeometry args={[1.08, 1]} />
        <meshStandardMaterial
          wireframe
          color="#38bdf8"
          emissive="#0ea5e9"
          emissiveIntensity={1.2}
          transparent
          opacity={0.75}
        />
      </mesh>

      {/* 3. Jaula cristalina externa */}
      <mesh ref={outerCageRef}>
        <icosahedronGeometry args={[1.32, 0]} />
        <meshStandardMaterial
          wireframe
          color="#a5b4fc"
          emissive="#6366f1"
          emissiveIntensity={0.75}
          transparent
          opacity={0.45}
        />
      </mesh>

      {/* 4. Anillo giroscópico 1 con satélite */}
      <group ref={ring1Ref}>
        <mesh>
          <torusGeometry args={[1.7, 0.018, 16, 72]} />
          <meshStandardMaterial
            color="#38bdf8"
            emissive="#0284c7"
            emissiveIntensity={1.1}
            roughness={0.2}
            metalness={0.8}
          />
        </mesh>
        <mesh ref={bead1Ref}>
          <sphereGeometry args={[0.065, 16, 16]} />
          <meshStandardMaterial
            color="#ffffff"
            emissive="#38bdf8"
            emissiveIntensity={2.5}
          />
        </mesh>
      </group>

      {/* 5. Anillo giroscópico 2 con satélite */}
      <group ref={ring2Ref} rotation={[0.6, 0.8, 0]}>
        <mesh>
          <torusGeometry args={[2.05, 0.016, 16, 72]} />
          <meshStandardMaterial
            color="#818cf8"
            emissive="#4f46e5"
            emissiveIntensity={1.0}
            roughness={0.2}
            metalness={0.8}
          />
        </mesh>
        <mesh ref={bead2Ref}>
          <sphereGeometry args={[0.06, 16, 16]} />
          <meshStandardMaterial
            color="#ffffff"
            emissive="#818cf8"
            emissiveIntensity={2.2}
          />
        </mesh>
      </group>

      {/* 6. Anillo 3 de horizonte cuántico */}
      <group ref={ring3Ref} rotation={[-0.4, 0.2, 0.5]}>
        <mesh>
          <torusGeometry args={[2.38, 0.012, 16, 64]} />
          <meshStandardMaterial
            color="#c084fc"
            emissive="#9333ea"
            emissiveIntensity={0.85}
            transparent
            opacity={0.65}
          />
        </mesh>
      </group>

      {/* 7. Nube de partículas sinápticas */}
      <points ref={particlesRef}>
        <bufferGeometry>
          <bufferAttribute
            attach="attributes-position"
            args={[positions, 3]}
          />
          <bufferAttribute
            attach="attributes-color"
            args={[colors, 3]}
          />
        </bufferGeometry>
        <pointsMaterial
          size={0.048}
          vertexColors
          transparent
          opacity={0.85}
          blending={THREE.AdditiveBlending}
          depthWrite={false}
        />
      </points>
    </group>
  )
}

// Fallback CSS 3D si WebGL no está disponible
function Fallback3DAnimation() {
  return (
    <div className="relative w-44 h-44 flex items-center justify-center">
      <div className="absolute inset-0 rounded-full border-2 border-dashed border-sky-400/40 animate-spin" style={{ animationDuration: '8s' }}></div>
      <div className="absolute inset-3 rounded-full border-2 border-indigo-400/50 animate-spin" style={{ animationDuration: '6s', animationDirection: 'reverse' }}></div>
      <div className="w-20 h-20 rounded-full bg-gradient-to-tr from-sky-500 to-indigo-600 shadow-[0_0_35px_rgba(56,189,248,0.65)] animate-pulse"></div>
    </div>
  )
}

const DEFAULT_STEPS = [
  'Iniciando entorno inteligente...',
  'Sincronizando modelos neuronales...',
  'Cargando tu espacio personal...',
  'Preparando interfaz...',
]

export default function Brain3DLoader({
  text = '',
  isExiting = false,
  fullScreen = true,
  showSteps = true,
}) {
  const [currentStepIndex, setCurrentStepIndex] = useState(0)
  const [webglSupported, setWebglSupported] = useState(true)

  // Verificación de soporte WebGL
  useEffect(() => {
    try {
      const canvas = document.createElement('canvas')
      const gl = canvas.getContext('webgl') || canvas.getContext('experimental-webgl')
      if (!gl) setWebglSupported(false)
    } catch {
      setWebglSupported(false)
    }
  }, [])

  // Rotación suave de mensajes de estado si no se pasa un texto fijo
  useEffect(() => {
    if (text) return
    const interval = setInterval(() => {
      setCurrentStepIndex((prev) => (prev + 1) % DEFAULT_STEPS.length)
    }, 1200)
    return () => clearInterval(interval)
  }, [text])

  const displayText = text
    ? (text.endsWith('...') ? text : `${text}...`)
    : DEFAULT_STEPS[currentStepIndex]

  return (
    <div
      className={`${
        fullScreen ? 'fixed inset-0 z-50' : 'relative w-full py-8'
      } flex flex-col items-center justify-center overflow-hidden transition-all duration-500 ease-out ${
        isExiting ? 'opacity-0 scale-95 pointer-events-none' : 'opacity-100 scale-100'
      }`}
      style={{
        background: fullScreen
          ? 'radial-gradient(ellipse at 50% 25%, rgba(14, 165, 233, 0.12), transparent 60%), radial-gradient(ellipse at 50% 80%, rgba(99, 102, 241, 0.08), transparent 70%), linear-gradient(180deg, #fafbfc 0%, #f1f5f9 100%)'
          : 'transparent',
      }}
    >
      {/* Resplandor ambiental de fondo */}
      <div className="absolute inset-0 pointer-events-none overflow-hidden" aria-hidden="true">
        <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[520px] h-[520px] bg-gradient-to-tr from-sky-400/20 via-indigo-500/15 to-purple-500/10 rounded-full blur-3xl opacity-75 animate-pulse" style={{ animationDuration: '4s' }} />
      </div>

      {/* Tarjeta contenedora con efecto cristal (Glassmorphic) */}
      <div className="relative z-10 flex flex-col items-center max-w-sm w-full px-6 py-6 mx-4 rounded-3xl bg-white/70 dark:bg-slate-900/60 backdrop-blur-2xl border border-white/60 dark:border-white/10 shadow-[0_20px_50px_rgba(15,23,42,0.08)]">
        
        {/* Badge superior tech */}
        <div className="inline-flex items-center gap-2 px-3 py-1 mb-2 rounded-full bg-sky-50 dark:bg-sky-950/40 border border-sky-200/80 dark:border-sky-800/60 text-sky-700 dark:text-sky-300 shadow-xs">
          <span className="relative flex h-2 w-2">
            <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-sky-400 opacity-75"></span>
            <span className="relative inline-flex rounded-full h-2 w-2 bg-sky-500"></span>
          </span>
          <span className="text-[11px] font-semibold tracking-wider uppercase font-mono">
            MybrAIn Core 3D
          </span>
        </div>

        {/* Viewport 3D con Three.js */}
        <div className="relative w-56 h-56 md:w-64 md:h-64 flex items-center justify-center my-1 select-none">
          {webglSupported ? (
            <Canvas
              camera={{ position: [0, 0, 5.4], fov: 45 }}
              dpr={[1, 2]}
              gl={{
                antialias: true,
                alpha: true,
                powerPreference: 'high-performance',
              }}
              style={{ width: '100%', height: '100%', pointerEvents: 'auto' }}
            >
              <NeuralCoreScene />
            </Canvas>
          ) : (
            <Fallback3DAnimation />
          )}
        </div>

        {/* Marca y Logotipo MybrAIn */}
        <div className="flex items-center gap-2.5 mt-1">
          <img
            src="/logo-mybrain.png"
            alt="MybrAIn"
            className="w-7 h-7 object-contain drop-shadow-xs"
            decoding="async"
          />
          <h2 className="text-xl font-bold tracking-tight text-slate-800 dark:text-white font-sans">
            My<span className="text-sky-600 dark:text-sky-400">brAIn</span>
          </h2>
        </div>

        {/* Mensaje de carga interactivo */}
        <div className="h-7 flex items-center justify-center mt-2">
          <p
            key={displayText}
            className="text-sm font-medium text-slate-600 dark:text-slate-300 text-center animate-fade-in"
          >
            {displayText}
          </p>
        </div>

        {/* Barra de progreso de carga Neón */}
        <div className="w-56 h-1.5 bg-slate-200/80 dark:bg-slate-700/60 rounded-full overflow-hidden mt-3 relative shadow-inner">
          <div className="absolute top-0 bottom-0 left-0 bg-gradient-to-r from-sky-400 via-blue-500 to-indigo-500 rounded-full animate-loader-beam shadow-[0_0_12px_rgba(56,189,248,0.8)]" />
        </div>

        {/* Subtexto sutil de estado */}
        {showSteps && (
          <div className="flex items-center justify-center gap-3 mt-4 text-[11px] font-mono text-slate-500 dark:text-slate-400">
            <span>● NEURAL ONLINE</span>
            <span>·</span>
            <span>E2E ENCRYPTED</span>
          </div>
        )}
      </div>

      {/* Estilos adicionales para la barra de carga beam y animaciones */}
      <style>{`
        @keyframes loaderBeam {
          0% {
            left: -40%;
            width: 35%;
          }
          50% {
            left: 25%;
            width: 55%;
          }
          100% {
            left: 105%;
            width: 35%;
          }
        }
        .animate-loader-beam {
          animation: loaderBeam 1.6s cubic-bezier(0.4, 0, 0.2, 1) infinite;
        }
        @keyframes fadeInLoader {
          from {
            opacity: 0;
            transform: translateY(3px);
          }
          to {
            opacity: 1;
            transform: translateY(0);
          }
        }
        .animate-fade-in {
          animation: fadeInLoader 0.35s ease-out forwards;
        }
      `}</style>
    </div>
  )
}
