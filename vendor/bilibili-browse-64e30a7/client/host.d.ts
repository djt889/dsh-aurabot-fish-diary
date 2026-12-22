import type { ComponentType, ReactNode } from 'react'

declare global {
  const ui: {
    Card: ComponentType<{ title: string; desc?: string; extra?: ReactNode; children?: ReactNode }>
    Select: ComponentType<{
      ariaLabel: string
      value: string
      options: { value: string; label: string }[]
      disabled?: boolean
      placeholder?: string
      onChange(value: string): void
    }>
    Switch: ComponentType<{ on: boolean; onChange(value: boolean): void }>
    Btn: ComponentType<{
      disabled?: boolean
      small?: boolean
      kind?: string
      onClick(): void
      children: ReactNode
    }>
    Empty: ComponentType<{ icon: string; text: string }>
    Row: ComponentType<{ label: string; hint?: string; children: ReactNode }>
  }
}
