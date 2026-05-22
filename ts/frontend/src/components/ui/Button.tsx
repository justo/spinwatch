import type { ButtonHTMLAttributes, ReactNode } from 'react'

type Variant = 'primary' | 'secondary' | 'ghost'

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant
  children: ReactNode
}

export function Button({ variant = 'secondary', children, className, ...rest }: ButtonProps) {
  return (
    <button className={'sw-btn sw-btn--' + variant + (className ? ' ' + className : '')} {...rest}>
      {children}
    </button>
  )
}
