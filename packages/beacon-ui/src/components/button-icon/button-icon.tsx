import React from 'react'
import { useBeaconUiAction } from '../../actions/useBeaconUiAction'
import type { BeaconUiAction } from '../../actions/registry'
import './button-icon.css'

interface ButtonIconProps {
  action: BeaconUiAction
  onAction: () => unknown
  children: React.ReactNode
  className?: string
  ariaLabel?: string
  enabled?: boolean
}

export const ButtonIcon: React.FC<ButtonIconProps> = ({
  action,
  onAction,
  children,
  className = '',
  ariaLabel,
  enabled
}) => {
  const bind = useBeaconUiAction('custom', action, onAction, { label: ariaLabel, enabled })

  return (
    <div className={`button-icon ${className}`} aria-label={ariaLabel} {...bind}>
      {children}
    </div>
  )
}
