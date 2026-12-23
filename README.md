# mistral-team

`/mistral <opdracht>` laat een team van zes headless Mistral Vibe-agents (`vibe -p`) een opdracht uitvoeren in een aparte git-worktree. `/mistral stop` stopt het team. Het paneel "Mistral team" toont wie wat doet.

1. De assistant maakt een plan en geeft de twee subagents elk een onderzoeksvraag.
2. De subagents zoeken tegelijk in het project, alleen-lezen.
3. De implementer schrijft de wijziging.
4. De reviewer en de tester beoordelen die tegelijk. Keurt één van beide af, dan gaat het terug naar de implementer, tot drie rondes.
5. De assistant vat samen. Met "Overnemen in project" zet je de patch in je werkmap.

Claude kan het team ook zelf inschakelen, met de tool `delegate`, voor programmeertaken van enige omvang. De uitkomst komt dan vanzelf in het gesprek terug; Claude controleert de patch en neemt hem over.

De tester mag zonder te vragen shell-commando's uitvoeren met de rechten van je gebruiker. De worktree is geen sandbox.

Nodig: de Mistral-CLI (`uv tool install mistral-vibe`; in een cloudsessie installeert de mod die zelf) en een sleutel van je Mistral-abonnement (Vibe-webapp, Code, Vibe CLI), via `vibe --setup` of `MISTRAL_API_KEY`.

## Installeren

In Claude Code in een terminal:

```
/plugin install mistral-team --marketplace Naardje/mistral-team
```

Of vanuit een shell, bijvoorbeeld in het setup-script van een cloudomgeving:

```
claude plugin install mistral-team --marketplace Naardje/mistral-team
```
