import Brain3DLoader from './Brain3DLoader'

export const Component = ({
  size = 180,
  text = 'Entrando...',
  isExiting = false,
  fullScreen = true,
  showSteps = false,
}) => {
  return (
    <Brain3DLoader
      text={text}
      isExiting={isExiting}
      fullScreen={fullScreen}
      showSteps={showSteps}
    />
  )
}

export default Component
