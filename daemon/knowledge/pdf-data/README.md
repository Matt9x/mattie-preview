# Offline PDF text resources

`npm ci --strict-peer-deps` installs `pdfjs-dist@6.5.438` from npm. The knowledge extractor reads the installed `cmaps/` and `standard_fonts/` files on demand, without a runtime download. `unpdf` supplies the PDF parser.

The notices in this directory describe the Adobe, Foxit, and Liberation Sans resources used by the extractor. See the upstream release for the package and its notices. [pdfjs-dist 6.5.438](https://www.npmjs.com/package/pdfjs-dist/v/6.5.438)
