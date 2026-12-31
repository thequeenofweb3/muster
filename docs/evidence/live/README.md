<!-- SPDX-License-Identifier: Apache-2.0 -->
# Live runs of "Hire a team", 2026-12-31

`hire-the-team-2026-12-31.mp4` is a capture of the page during a live testnet run, at normal
speed; the GIF is the same capture at 4x.

## The recorded run

The page plays this run when testnet is slow (`web/src/live/recorded-run.json`). It was made with
`pnpm web:live --record`, which uses the page's own code. The buyer hired three agents for 5.00
testnet USDC, approved the first part, ignored the second, and claimed the third back:
3.50 USDC went to two agents and 1.50 USDC returned to the buyer.

| Time | What happened | Transaction |
|---|---|---|
| 12 s | Opened test accounts and bought 5.50 USDC | [`06f539310a58`](https://stellar.expert/explorer/testnet/tx/06f539310a58b9f897673a468136c1d3969c0c5911b468fe63c44f8e93d0a082) |
| 18 s | Hired the team and locked 5.00 USDC | [`30499f2762f9`](https://stellar.expert/explorer/testnet/tx/30499f2762f97aaa99c51618b10616d33763b3c4dea4f85ba52abae3d8561410) |
| 37 s | Price agent delivered | [`cd9adf4a7839`](https://stellar.expert/explorer/testnet/tx/cd9adf4a7839d496d0b2bbbc38274d7bfe3f32494a88c15f6cd10c5b4d3eb997) |
| 42 s | Writer agent delivered | [`61b38c89519d`](https://stellar.expert/explorer/testnet/tx/61b38c89519ddd075e4e9d8be72d9280fa608e3588f757dd98f729e67724511f) |
| 47 s | You approved, Price agent was paid | [`08273a705eda`](https://stellar.expert/explorer/testnet/tx/08273a705edaa4db990dab00971d03d71c5d1e1ab3003ff40d11a2a8f7432635) |
| 68 s | Writer agent collected its own pay | [`dd6ed23314c5`](https://stellar.expert/explorer/testnet/tx/dd6ed23314c54eaec19e6a74581712e3dab2806a1b61f40d758b663f959be538) |
| 73 s | You reported the missed deadline | [`de2deae4f8a0`](https://stellar.expert/explorer/testnet/tx/de2deae4f8a0f55b86e8fe1edbf9bc34b3e64a1d7a8648c8d5f7b13a5a17fd70) |
| 97 s | The escrow returned the money to you | [`85dc882fe697`](https://stellar.expert/explorer/testnet/tx/85dc882fe6977ca76b4a8ea8fb5563169f5bd03dc4ecdc172a30191b5e4b5aca) |
| 102 s | Closed the escrow | [`02400ebf2d55`](https://stellar.expert/explorer/testnet/tx/02400ebf2d552886e5483e06c6569e7d28419c684f301bf23eff1e669205d767) |

Two more runs the same day covered the other cases: everyone delivers (5.00 USDC paid) and nobody
does (5.00 USDC returned).

## The deployment

| | |
|---|---|
| TaskBoard | `CAAM24IC7SFYXFDYVLESQ3X2LYNASS3O5DEZLSMTBWPWKNOBQDS4GX7E` |
| CoalitionEscrow | `CBMZU47AHD4KHHRF4JXJBLHJL6HIG4M4TNEHDKBEABENTV2UHF5MSOL7` |
| CoalitionLifecycle | `CCK3LTV3CEWXNBZJNRX3P5WPCR2IJHTWBVOOWDSGMF7S3TAHZTMSZMNL` |
| ReputationBridge | `CDNNTXXX3GCTYRWDR67SZUKIMR6QZNLMF6FMO3P7IHHSTO5QWZBPKDZP` |
| USDC (Circle's testnet asset) | `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` |

Windows: delivery 45 s, agent collects after 20 s of silence, a claim expires after
20 s. They are this short so the run can be watched; a real job would use hours or days.
