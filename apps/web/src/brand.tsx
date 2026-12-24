import { ShieldCheck } from "lucide-react"

export function Brand() {
  return (
    <div className="brand">
      <span className="brand-icon">
        <ShieldCheck size={22} strokeWidth={1.8} />
      </span>
      <span>payproof</span>
    </div>
  )
}
