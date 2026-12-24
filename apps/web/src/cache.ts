import { InMemoryCache } from "@apollo/client"
import type { WorkspaceQuery } from "./graphql/generated/graphql"

type Page = WorkspaceQuery["invoices"]

/** Append later pages of the invoice queue. A request without a cursor starts the queue again. */
export const createCache = () =>
  new InMemoryCache({
    typePolicies: {
      Query: {
        fields: {
          invoices: {
            keyArgs: false,
            merge: (existing: Page | undefined, incoming: Page, { args }): Page =>
              existing && args?.after
                ? { ...incoming, items: [...existing.items, ...incoming.items] }
                : incoming,
          },
        },
      },
    },
  })
