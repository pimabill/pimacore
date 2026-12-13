---
title: Money
description: Exact amounts in bigint minor units, with explicit rounding.
---

`Money` is an immutable amount in **integer minor units** (`bigint`) plus an ISO 4217 currency. There are no floats anywhere near it.

```ts
import { Money } from 'pimacore'

Money.of(1_000_00n, 'USD')            // $1,000.00 from minor units
Money.fromDecimal('1000.00', 'USD')   // the same, from a decimal string
Money.fromDecimal('100000', 'UGX')    // UGX has no minor unit
Money.zero('EUR')
```

## Arithmetic

```ts
const price = Money.fromDecimal('19.99', 'USD')

price.plus(price)            // 39.98
price.times(3n)              // 59.97
price.mulDiv(18n, 100n)      // 18% → 3.60, half-up by default
price.negate().abs()
price.compare(other)         // -1 | 0 | 1; mixing currencies throws
```

Operations between different currencies throw instead of guessing.

## Splitting without losing cents

`allocate` splits an amount by weights so the parts always add up to the whole. Leftover minor units go to the largest fractional shares, with ties going to the earliest weight.

```ts
Money.fromDecimal('100.00', 'USD').allocate([1, 1, 1])
// 33.34, 33.33, 33.33
```

## Serialising

```ts
price.toDecimalString()   // '19.99'
price.toJSON()            // { amount: '1999', currency: 'USD' }
```

`amount` is a string of minor units, because JSON numbers cannot hold every `bigint`.

## Quantities

Document quantities are exact decimal strings (`'1'`, `'2.5'`), never floats. Line totals are computed exactly, with rounding happening once, at the currency's precision.

## Currencies

The default registry covers ISO 4217 with the correct exponents. Register additional currencies, such as a loyalty point or a crypto asset, on your own `CurrencyRegistry`.
