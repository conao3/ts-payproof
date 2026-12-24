import { useState, type FormEvent } from "react"
import { useApolloClient, useMutation } from "@apollo/client/react"
import { Button, Input, Label, TextField } from "react-aria-components"
import { ArrowRight, LockKeyhole } from "lucide-react"
import { Brand } from "./brand.tsx"
import { LoginDocument } from "./graphql/generated/graphql"

export function LoginView({
  viewerError,
  onSignedIn,
}: {
  viewerError: string | undefined
  onSignedIn: () => Promise<unknown>
}) {
  const [login] = useMutation(LoginDocument)
  const apollo = useApolloClient()
  const [key, setKey] = useState("")
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  async function signIn(event: FormEvent) {
    event.preventDefault()
    setBusy(true)
    setError("")
    try {
      await login({ variables: { accessKey: key } })
      setKey("")
      await apollo.clearStore()
      await onSignedIn()
    } catch (e) {
      setError(e instanceof Error ? e.message : "Unable to sign in")
    } finally {
      setBusy(false)
    }
  }
  return (
    <main className="login-page">
      <section className="login-story">
        <Brand />
        <div>
          <p className="eyebrow">Invoice review, with a second pair of eyes.</p>
          <h1>
            The invoice looks familiar.
            <br />
            The bank account doesn’t.
          </h1>
          <p>
            Process the work. Verify the change.
            <br />
            Keep a record of every decision.
          </p>
        </div>
        <span className="quiet">Built for Canadian construction businesses</span>
      </section>
      <section className="login-form">
        <div className="login-card">
          <LockKeyhole size={28} />
          <h2>Open your workspace</h2>
          <p>
            Enter your private operator or approver access key. Your permissions are checked on the
            server.
          </p>
          <form onSubmit={signIn}>
            <TextField value={key} onChange={setKey} type="password" isRequired>
              <Label>Access key</Label>
              <Input autoComplete="current-password" />
            </TextField>
            <Button type="submit" className="primary wide" isDisabled={busy || !key}>
              {busy ? "Signing in…" : "Sign in"}
              <ArrowRight size={17} />
            </Button>
          </form>
          {(error || viewerError) && (
            <p role="alert" className="error">
              {error || viewerError}
            </p>
          )}
          <p className="demo-note">
            Hackathon demonstration / Synthetic business data / Simulated payments
          </p>
        </div>
      </section>
    </main>
  )
}
