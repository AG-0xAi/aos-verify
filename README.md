# aos-verify

Workflow reutilizable de AOS: mide el gate (`aos/verify.json`) en el repo del dev y pide a aos-api un recibo firmado.
El rojo también se firma. Si un PR cambia `aos/verify.json` o `aos/verify.d/`, se mide con la definición de la rama base.

Gate partido: a los `commands` de `aos/verify.json` se suman los de cada `aos/verify.d/<spec>.json` (`{"commands": [...]}`),
como en `aos verify` local. Sin fragmentos se comporta igual que antes (mismo plan y mismo digest); con solo fragmentos
mide su unión; un fragmento roto o un comando repetido entre dos fragmentos es rojo.

Un repo de cliente lo invoca con `.github/workflows/aos-verify.yml`:

```yaml
name: aos-verify
on: [pull_request, push]
permissions:
  id-token: write
  contents: read
jobs:
  verify:
    uses: AG-0xAi/aos-verify/.github/workflows/verify.yml@v1
    with: { api-url: 'https://api.aos.example', audience: 'https://api.aos.example' }
```

Fuente en `deploy/aos-verify/` del monorepo; el coordinador la publica en `AG-0xAi/aos-verify` con la etiqueta `v1`.
Antes de publicar, verifica que el sha fijado de `actions/setup-node` corresponde a su tag.
