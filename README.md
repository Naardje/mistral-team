# mistral-team

`/mistral <opdracht>` laat een team van zes headless Mistral Vibe-agents (`vibe -p`) een opdracht uitvoeren in een aparte git-worktree. `/mistral stop` stopt het team. Het paneel "Mistral team" toont wie wat doet.

1. De assistant maakt een plan en geeft de twee subagents elk een onderzoeksvraag.
2. De subagents zoeken tegelijk in het project, alleen-lezen.
3. De implementer schrijft de wijziging.
4. De reviewer en de tester beoordelen die tegelijk. Keurt één van beide af, dan gaat het terug naar de implementer, tot drie rondes.
5. De assistant vat samen. Met "Overnemen in project" zet je de patch in je werkmap.

Claude verdeelt programmeerwerk zelf: elke taak wordt gesplitst in twee ongeveer gelijke delen, één voor Claude en één voor het team (met de tool `delegate`), die tegelijk lopen. Het streven is 50/50, met een marge tot 70/30 naar beide kanten. Dit is een instructie aan Claude en geen harde meting. Claude controleert de patch van het team, neemt hem over en meldt de verdeling.

De tester mag zonder te vragen shell-commando's uitvoeren met de rechten van je gebruiker. De worktree is geen sandbox.

Nodig: de Mistral-CLI (`uv tool install mistral-vibe`; in een cloudsessie installeert de mod die zelf) en een sleutel van je Mistral-abonnement (Vibe-webapp, Code, Vibe CLI), via `vibe --setup` of `MISTRAL_API_KEY`.

## Als er iets misgaat

- **Storing of limiet:** een agent krijgt tot vier pogingen en gaat verder waar hij stopte. Na een storing wacht hij eerst 15, 60 en 180 seconden.
- **Herstart van de sessie of de mod:** het team gaat vanzelf verder vanaf de laatste afgeronde stap, tot vijf keer per opdracht. Is de cloudcontainer vervangen, dan begint de opdracht opnieuw.
- **Een agent blijft falen:** zonder plan, onderzoek of samenvatting gaat het team door. Lukt de review of de test niet, dan blijft de patch bewaard, maar geldt hij niet als goedgekeurd.
- **Mistral weigert** (sleutel, abonnement of een geblokkeerde host): het team stopt meteen en het paneel zegt wat je kunt doen. In een cloudomgeving moet `api.mistral.ai` bij de toegestane hosts staan.
- Claude hoort altijd hoe een taak van `delegate` afliep en werkt dan zelf verder, tenzij je het team zelf stopte.

## Installeren

In Claude Code in een terminal:

```
/plugin install mistral-team --marketplace Naardje/mistral-team
```

Of vanuit een shell, bijvoorbeeld in het setup-script van een cloudomgeving:

```
claude plugin install mistral-team --marketplace Naardje/mistral-team
```
