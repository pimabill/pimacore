export type PartyKind = 'person' | 'organisation'
export type PartyRole = 'customer' | 'supplier' | 'employee' | 'other'

/** One party, many roles. A customer and a supplier can be the same company. */
export interface Party {
  readonly id: string
  readonly tenantId: string
  readonly kind: PartyKind
  readonly displayName: string
  readonly legalName: string | null
  readonly taxId: string | null
  readonly roles: readonly PartyRole[]
  readonly createdAt: string
}

export interface Address {
  readonly id: string
  readonly partyId: string
  readonly kind: 'billing' | 'shipping' | 'other'
  readonly line1: string
  readonly line2: string | null
  readonly city: string
  readonly region: string | null
  readonly postalCode: string | null
  readonly country: string
}

export interface Contact {
  readonly id: string
  readonly partyId: string
  readonly kind: 'email' | 'phone' | 'other'
  readonly value: string
  readonly label: string | null
}

export interface CreatePartyInput {
  readonly kind: PartyKind
  readonly displayName: string
  readonly legalName?: string | null
  readonly taxId?: string | null
  readonly roles: readonly PartyRole[]
}

export interface UpdatePartyInput {
  readonly displayName?: string
  readonly legalName?: string | null
  readonly taxId?: string | null
}

/** A new address. `line2`, `region` and `postalCode` may be left out. */
export interface AddressInput {
  readonly kind: Address['kind']
  readonly line1: string
  readonly line2?: string | null
  readonly city: string
  readonly region?: string | null
  readonly postalCode?: string | null
  readonly country: string
}

/** A new contact. `label` may be left out. */
export interface ContactInput {
  readonly kind: Contact['kind']
  readonly value: string
  readonly label?: string | null
}

/** A party with its addresses and contacts. */
export interface PartyDetails extends Party {
  readonly addresses: readonly Address[]
  readonly contacts: readonly Contact[]
}
