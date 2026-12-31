import { useState } from 'react'
import { Button } from '../../shared/components/Button'
import { Icon } from '../../shared/components/Icon'

/** How a scene is moved with a mouse, fingers and keys. */
export function MoveHelp() {
  return (
    <p>
      Drag to turn, scroll or pinch to come closer, and drag with the right button or two fingers to move
      sideways. A press puts that place in the middle. On the keyboard: the arrow keys turn, with Shift they
      move sideways, + and − come closer and go away.
    </p>
  )
}

/** The same, folded to a button. */
export default function HowToMove() {
  const [help, setHelp] = useState(false)
  return (
    <>
      <Button variant="quiet" aria-expanded={help} onClick={() => setHelp(!help)}><Icon name="help" />How to move</Button>
      {help && <MoveHelp />}
    </>
  )
}
