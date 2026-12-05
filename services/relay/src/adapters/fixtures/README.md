`tdx_quote.hex` and `tdx_quote_collateral.json` are the sample Intel TDX quote
and its Intel collateral from Phala's dcap-qvl repository
(`sample/tdx_quote`, `sample/tdx_quote_collateral.json`,
https://github.com/Phala-Network/dcap-qvl, Apache-2.0). The quote comes from
real TDX hardware that has nothing to do with Umbra. The tests use the pair to
exercise the DCAP verification path offline, at a time inside the
collateral's validity window (2025-06-19 to 2025-07-19).
