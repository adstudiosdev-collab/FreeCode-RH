# FreeCode R.H.

[![ci](https://github.com/adstudiosdev-collab/FreeCode-RH/actions/workflows/ci.yml/badge.svg)](https://github.com/adstudiosdev-collab/FreeCode-RH/actions/workflows/ci.yml)
[![license](https://img.shields.io/github/license/adstudiosdev-collab/FreeCode-RH)](LICENSE)

> **Free AI Model Router**  
> *Haciendo la IA capaz accesible para todos.*

FreeCode R.H. es un plugin de código abierto para OpenCode 2 que selecciona modelos gratuitos elegibles, mantiene la selección por sesión y realiza failover cuando un modelo agota su cuota, queda limitado, deja de estar disponible o no dispone de suficiente contexto.

[English](README.md) · [Arquitectura](docs/ARCHITECTURE.md) · [Instalación](docs/INSTALL.md) · [Configuración](docs/CONFIGURATION.md) · [Resolución de problemas](docs/TROUBLESHOOTING.md) · [Contribuir](CONTRIBUTING.md) · [Seguridad](SECURITY.md) · [Licencia y avisos](NOTICE)

---

## Qué está implementado

- **Lista de proveedores gratuitos** con comprobación final de elegibilidad contra los datos en vivo del proveedor. Los planes de suscripción que informan precio 0 nunca se usan.
- **Selección por ranking** usando entradas de tableros almacenadas localmente: LMArena (agent, webdev, text) y Artificial Analysis (coding, agentic, intelligence). Los modelos «stealth» nuevos sin benchmarks se detectan y sitúan cerca de la cabeza.
- **Modos virtuales de enrutado**: `free/auto` (por defecto), `free/nix` (pool filtrado por NixBench), `free/quality`, `free/efficient` y `free/adaptive` (clasificación local de la tarea).
- **Selección pegajosa por sesión** y failover automático con enfriamientos por clase (cuota, rate, servidor, no disponible, contexto).
- **Comprobaciones de ventana de contexto**, límites de tokens aprendidos desde los mensajes de error del proveedor y soporte de compactación nativa (resumen local `summary`, nunca checkpoint de proveedor).
- **Gestión de cuota del proveedor** desde cabeceras `x-ratelimit-*`; el silencio no se trata como cero.
- **Reparto de proveedores por conversación para subagentes**: los hijos heredan el modelo del padre pero reciben un modelo gratuito de un proveedor distinto mientras existan alternativas.
- **Detección de bucles** de llamadas a herramientas repetidas (`loops.mts`) y, opcionalmente, de texto generado repetido (`generation-loops.mts`). Solo se conservan hashes y números locales; nunca se almacena ni transmite el prompt, la respuesta o credenciales.
- **Registros locales de rendimiento** separando el tiempo propio del modelo, el tiempo de herramientas, la dificultad y la especialidad, rotados a 1 MiB.
- **Instaladores en shell**, un comando wrapper, pruebas unitarias y scripts end-to-end herméticos para escenarios seleccionados.

Este es un **plugin de OpenCode 2**, no un servicio HTTP independiente de enrutado de modelos. No garantiza capacidad, no evita límites de proveedores ni hace modelos de pago gratuitos.

---

## Requisitos

- **OpenCode 2.x** en tu `PATH` (`opencode --version` debe reportar 2.x; el instalador rechaza 1.x).
- **Node.js 22.18+** o **Bun**. El instalador comprueba el primer `node` en `PATH`; si es anterior a 22.18 la instalación falla a menos que lo quites de `PATH` y uses `bun`.
- **Shell compatible con Bash** (Linux, macOS o WSL). Windows nativo no está validado.
- Al menos una ruta proveedor/modelo disponible en OpenCode (tier gratuito o plan gratis).

Opcional para desarrollo y pruebas:

- `shellcheck` para `npm run lint:sh`.
- `timeout` (GNU coreutils) o `gtimeout` en macOS; requerido por los scripts end-to-end.
- `python3` y `PyYAML==6.0.3` para las pruebas de regresión de la caché NixBench (`ci/test-*.py`).

---

## Instalación rápida

```sh
git clone https://github.com/adstudiosdev-collab/FreeCode-RH
cd FreeCode-RH
./scripts/install.sh          # añade --bb para también registrar un agente bb
```

El instalador:

- Verifica la versión mayor de OpenCode y la versión de Node.
- Copia el código del plugin (`src/plugin/index.ts` y todos los módulos `src/*.mts`) en `~/.config/opencode/free-router/plugin/` (o `$XDG_CONFIG_HOME/opencode/free-router`, o `--dir RUTA`).
- Ejecuta el primer ranking (descarga catálogos de LMArena y OpenRouter; clave opcional de Artificial Analysis en `ranker.env`).
- Enlaza `opencode-free` en `~/.local/bin` cuando ese directorio está en tu `PATH` (para poder ejecutar `opencode-free` desde cualquier sitio). Vuelve a ejecutar el instalador para actualizar.

Tu configuración, pines, claves, datos de ranking y estado **nunca se sobrescriben**. La única edición que se hace nunca a un `free.jsonc` existente es la migración de la entrada antigua `plugin` al array `plugins` de opencode 2.

### Opciones del instalador

```
./scripts/install.sh [--bb] [--dir RUTA] [--no-rank] [--agent-guidance]
  --bb              registra también un agente ACP "Free (auto)" en bb (proveedor acp-free)
  --dir RUTA        directorio de instalación (por defecto: $XDG_CONFIG_HOME/opencode/free-router o ~/.config/opencode/free-router)
  --no-rank         omite la primera ejecución del ranking
  --agent-guidance  instala el archivo de guía del agente (trabajo en background, sin sondeo) y lo registra en "instructions" de free.jsonc
```

Tras la instalación:

```sh
opencode-free                 # TUI en free/auto
opencode-free run "..."       # one-shot
opencode-free acp             # agente ACP (Zed, JetBrains, bb, …)
```

### Modelos virtuales

| Modelo           | Enruta a                                                          |
|------------------|-------------------------------------------------------------------|
| `free/auto`      | Mejor modelo gratuito rankeado en general                         |
| `free/nix`       | Solo un modelo con ejecución NixBench registrada (falla cerrado)  |
| `free/quality`   | Mismos modelos gratuitos, rankeados para trabajo duro             |
| `free/efficient` | Rankeados para velocidad y fiabilidad                             |
| `free/adaptive`  | Usa clasificación local de la tarea para reponderar el ranking    |

Los cinco se mantienen pegajosos por sesión y hacen failover dentro de su propio ranking.

---

## Claves de proveedores

Las claves que ya tengas vía `opencode auth login` o en tu entorno funcionan. De lo contrario, ponlas en `~/.config/opencode/free-router/providers.env` (el instalador crea el archivo con modo 0600).

```sh
# OPENROUTER_API_KEY=            # https://openrouter.ai/keys (solo modelos :free)
# GROQ_API_KEY=                  # https://console.groq.com/keys
# CEREBRAS_API_KEY=              # https://cloud.cerebras.ai
# GOOGLE_GENERATIVE_AI_API_KEY=  # https://aistudio.google.com/apikey (proyecto sin facturación)
# NVIDIA_API_KEY=                # https://build.nvidia.com (gratis, limitado; solo modelos 0-priced)
# MISTRAL_API_KEY=               # https://console.mistral.ai/api-keys (plan Experiment gratis; Devstral Small, Codestral, Mistral Small)
# ZHIPU_API_KEY=                 # https://z.ai/manage-apikey/apikey-list (GLM Flash gratis; una cuenta BigModel China usa la misma variable)
# MODELSCOPE_API_KEY=            # https://modelscope.cn/my/myaccesstoken (inferencia gratis; registro pide teléfono)
```

**Usa solo cuentas de plan gratuito.** Los modelos de Groq, Cerebras, Google y Mistral cuentan como gratuitos por sus tiers gratuitos, así que una clave con facturación habilitada **puede ser cobrada**.

Una `ARTIFICIAL_ANALYSIS_API_KEY` opcional en `ranker.env` añade puntuaciones de Artificial Analysis (clave gratis, 100 peticiones/día). Sin ella, el ranking usa solo LMArena.

---

## Configuración

La configuración es opcional y se fusiona con los valores por defecto incluidos. Mantén las claves reales fuera del control de versiones.

```json
{
  "allowProviders": ["opencode", "openrouter"],
  "excludeProviders": ["proveedor-ejemplo"],
  "projects": {
    "/ruta/a/privado": { "allowProviders": ["opencode"] }
  },
  "loops": { "enabled": "adaptive" },
  "generationLoops": { "enabled": true }
}
```

- `allowProviders` es el interruptor estricto para código privado (solo esos proveedores pueden usarse). `freeTier` **se fusiona** con los valores por defecto; no los reemplaza.
- `projects` aplica reglas de proveedor por directorio (un padre cubre a sus hijos) o por `project:<id>`. Los subagentes heredan la política del proyecto.
- `loops.enabled` vale `"adaptive"` por defecto (solo `free/adaptive` se vigila porque puede recuperarse cambiando de modelo); `false` desactiva, `true` vigila todos los modos.
- `generationLoops.enabled` es `false` por defecto; pon `true` para vigilar el texto y el razonamiento en streaming en cualquier modo.

Consulta [docs/CONFIGURATION.md](docs/CONFIGURATION.md) para la referencia completa y ejemplos.

---

## Modelos filtrados por NixBench

El fork provee `free/nix`, que enruta solo a modelos con una ejecución NixBench registrada. El catálogo legible por máquina y los resultados de filtrado están en `data/nixbench-ranking.json`. El plugin refresca su copia local desde la rama por defecto de este repositorio cada seis horas y comprueba el modelo seleccionado contra la lista de modelos viva de OpenCode antes de usarlo. Si no hay modelos elegibles puntuados, `free/nix` falla cerrado.

GitHub Actions refresca el catálogo de OpenRouter desde [models.dev](https://models.dev) y filtra a lo sumo un modelo nuevo elegible por ejecución diaria con el corpus público de NixBench. La cola usa los mismos pesos del ranker de modelos gratuitos: LMArena agent y webdev, luego text, más Artificial Analysis coding, agentic e intelligence cuando `ARTIFICIAL_ANALYSIS_API_KEY` está definido en el workflow. Los modelos que no coinciden con esos tableros se filtran primero, la publicación más reciente por delante de un modelo pequeño. Los modelos puntuados siguen en orden de peso.

Para ejecutar los benchmarks tú mismo, añade un secreto `OPENROUTER_API_KEY` en Actions de tu fork y habilita Actions. Sin ese secreto, el workflow refresca el catálogo pero omite la ejecución del modelo. El precio del catálogo es una señal de elegibilidad, no prueba de que tu cuenta de OpenRouter pueda acceder al modelo gratis; la disponibilidad del proveedor se comprueba de nuevo en tiempo de ejecución.

Las puntuaciones son **resultados de filtrado de una sola ejecución**, no un ranking estable u oficial. NixBench 3.2.0 identifica su corpus público como de calibración, así que el JSON etiqueta explícitamente los resultados `screening-only`. Los runners de GitHub carecen de KVM, por lo que el workflow omite las tres tareas de VM de NixBench y registra ese alcance de 18 tareas con cada resultado.

---

## Privacidad y seguridad

**Los endpoints gratuitos pueden tener políticas de retención de datos específicas del proveedor.** No envíes código confidencial a un proveedor a menos que su política sea aceptable para ese trabajo. Usa restricciones de proveedor por proyecto (`allowProviders`, `excludeProviders`, `projects`) para limitar a dónde pueden ir las peticiones.

Un failover envía la **conversación completa** al siguiente proveedor gratuito sin preguntar; se aplican los términos de datos del nuevo proveedor. FreeCode R.H. no almacena prompts ni salidas de herramientas en sus propias métricas de ejecución (solo tamaños, hashes y números), pero OpenCode y el proveedor seleccionado tienen su propio comportamiento y políticas.

Lee [SECURITY.md](SECURITY.md) y [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) antes de reportar un problema o compartir diagnósticos.

---

## Desarrollo y pruebas

```sh
# Solo compilador y definiciones de tipos (sin scripts de instalación)
npm ci --ignore-scripts

# Comprobación de tipos (TypeScript 7, strict)
npm run check

# Pruebas unitarias (sin red, sin opencode)
npm test

# Análisis estático de scripts shell
npm run lint:sh

# Suite end-to-end hermética (requiere opencode 2, coreutils timeout/gtimeout)
npm run test:e2e

# Cobertura (Node 26+; flag experimental)
npm run test:coverage

# Prueba end-to-end de failover real: consume cuota real de OpenCode Zen, necesita red
./scripts/e2e-failover.sh
```

La suite e2e hermética (`npm run test:e2e`) ejecuta cinco scripts que consultan el catálogo local de opencode, escriben un ranking fijo y usan proveedores simulados en `127.0.0.1`. No requieren acceso a red ni claves de proveedor.

Pruebas Python para la infraestructura de caché NixBench:

```sh
python3 -m venv .venv && . .venv/bin/activate
pip install --disable-pip-version-check PyYAML==6.0.3
python3 test/nixbench-quota.test.py
python3 test/nixbench-cache.test.py
for test in ci/test-*.py; do python3 "$test" || exit; done
```

---

## Desinstalación

```sh
./scripts/uninstall.sh [--bb] [--purge] [--dir RUTA]
  --bb     también elimina el agente "free" de bb
  --purge  también borra tus claves, config, pines, ranking y estado (todo el directorio de instalación)
```

Sin `--purge` solo se eliminan el código y el wrapper; tu configuración, claves y estado se conservan.

---

## Atribución y licencia

FreeCode R.H. contiene código heredado de la familia **opencode-free-router**:

- **BSD-2-Clause** (original `lettland/opencode-free-router`, fork `dweee/opencode-free-router`). Copyright (c) 2026 Valksor. Ver [LICENSE](LICENSE).
- **MIT** (contribuciones originales de FreeCode R.H.). Copyright (c) 2026 Fernando Retamales - A&D Studios. Ver [LICENSES/MIT-CONTRIBUTIONS.txt](LICENSES/MIT-CONTRIBUTIONS.txt).
- **MIT** (detección de bucles de generación adaptada de `terry2010/opencode-loop-recover`, commit 4600e20). Ver [LICENSES/OPENCODE-LOOP-RECOVER-MIT.txt](LICENSES/OPENCODE-LOOP-RECOVER-MIT.txt).

Las puntuaciones de modelos provienen de [LMArena](https://lmarena.ai) (`lmarena-ai/leaderboard-dataset`) y [Artificial Analysis](https://artificialanalysis.ai). El filtrado NixBench usa el corpus público de [maximilianpw/nixbench](https://github.com/maximilianpw/nixbench) en una revisión fijada. No se implica afiliación con ninguno de los anteriores.

La expresión de licencia `BSD-2-Clause AND MIT` significa que **toda la distribución** debe satisfacer ambas licencias; **no** es una dual-licencia donde puedas elegir una.

Consulta [NOTICE](NOTICE) y el directorio [`LICENSES/`](LICENSES) para los textos completos.

---

## Donaciones opcionales

Las donaciones son totalmente opcionales. No desbloquean funciones, no cambian la prioridad del enrutado ni conceden derechos de soporte.

[![Apoya en Ko-fi](https://img.shields.io/badge/Ko--fi-Apoya%20al%20mantenedor-ff5e5b?logo=kofi&logoColor=white)](https://ko-fi.com/adstudiosvisuals)

---

## Contribuir

Consulta [CONTRIBUTING.md](CONTRIBUTING.md) para directrices sobre issues, pull requests y el flujo de trabajo de desarrollo.