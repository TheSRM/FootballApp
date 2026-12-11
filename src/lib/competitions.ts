export type Competition = {
  /** Código ESPN (slug de la URL). */
  code: string;
  name: string;
  fullName: string;
  landingLabel: string;
  selectedByDefault: boolean;
  /** Número de jornadas en la fase de liga. */
  matchdays: number;
  /** Temporada por defecto (año de inicio). */
  defaultSeason: number;
};

export const COMPETITIONS: Competition[] = [
  {
    code: "uefa.champions",
    name: "Champions",
    fullName: "UEFA Champions League",
    landingLabel: "Champions League",
    selectedByDefault: true,
    matchdays: 8,
    defaultSeason: 2026,
  },
  {
    code: "esp.1",
    name: "La Liga",
    fullName: "LaLiga EA Sports",
    landingLabel: "La Liga",
    selectedByDefault: false,
    matchdays: 38,
    defaultSeason: 2026,
  },
  {
    code: "esp.2",
    name: "Hypermotion",
    fullName: "LaLiga Hypermotion",
    landingLabel: "La Liga Hypermotion",
    selectedByDefault: false,
    matchdays: 42,
    defaultSeason: 2026,
  },
];

export function getCompetition(code: string): Competition | undefined {
  return COMPETITIONS.find((c) => c.code === code);
}

export function competitionName(code: string): string {
  return getCompetition(code)?.name ?? code;
}
