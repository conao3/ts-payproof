import * as z from "zod"
z.config({ jitless: true })
import React from "react"
import { createRoot, type Root } from "react-dom/client"
import { ApolloClient, HttpLink } from "@apollo/client"
import { ApolloProvider, useApolloClient, useMutation, useQuery } from "@apollo/client/react"
import { Brand } from "./brand.tsx"
import { createCache } from "./cache.ts"
import { LogoutDocument, ViewerDocument } from "./graphql/generated/graphql"
import { LoginView } from "./login-view.tsx"
import { Workspace } from "./workspace.tsx"
import "./style.css"

const client = new ApolloClient({
  link: new HttpLink({ uri: "/api/graphql", credentials: "same-origin" }),
  cache: createCache(),
})

function App() {
  const viewer = useQuery(ViewerDocument, { fetchPolicy: "no-cache" })
  const [logout] = useMutation(LogoutDocument)
  const apollo = useApolloClient()
  async function signOut() {
    await logout()
    await apollo.clearStore()
    await viewer.refetch()
  }
  const person = viewer.data?.viewer
  if (viewer.loading)
    return (
      <div className="loading-page">
        <Brand />
        <p>Opening your workspace…</p>
      </div>
    )
  if (!person)
    return <LoginView viewerError={viewer.error?.message} onSignedIn={() => viewer.refetch()} />
  return <Workspace person={person} signOut={signOut} />
}

const root = document.getElementById("root")
if (!root) throw new Error("Application root is missing")
const reactRoot: Root = import.meta.hot?.data.reactRoot ?? createRoot(root)
if (import.meta.hot) import.meta.hot.data.reactRoot = reactRoot
reactRoot.render(
  <React.StrictMode>
    <ApolloProvider client={client}>
      <App />
    </ApolloProvider>
  </React.StrictMode>,
)
