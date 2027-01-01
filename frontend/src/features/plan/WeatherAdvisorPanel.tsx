import { useQuery } from '@tanstack/react-query'
import { StatusBadge, type StateKind } from '../../shared/components/Badge'
import { Numbers } from '../../shared/components/Numbers'
import { evaluateFlightWeather, fetchWeatherForecast, type WeatherVerdict } from './weatherAdvisor'

interface Props {
  /** Centroid of the drawn target area, or null before one has been drawn. */
  lat: number | null
  lon: number | null
}

const VERDICT: Record<WeatherVerdict, { label: string; kind: StateKind }> = {
  go: { label: 'Good to fly', kind: 'done' },
  caution: { label: 'Take care', kind: 'caution' },
  'no-go': { label: 'Do not fly', kind: 'failed' },
}

export default function WeatherAdvisorPanel({ lat, lon }: Props) {
  const hasCoords = lat != null && lon != null

  const { data, isError } = useQuery({
    queryKey: ['weather-advisor', lat, lon],
    queryFn: () => fetchWeatherForecast(lat as number, lon as number),
    enabled: hasCoords,
    staleTime: 10 * 60_000, // forecasts don't change minute to minute
    retry: 1,
  })

  const assessment = data ? evaluateFlightWeather(data) : null

  return (
    <section className="fm-stack">
      <div className="fm-head">
        <h2>Weather</h2>
        {assessment && <StatusBadge {...VERDICT[assessment.verdict]} />}
      </div>
      <p className="fm-muted">
        {!hasCoords ? 'Known once the area is drawn.'
          : assessment ? assessment.summary
            : isError ? 'The forecast could not be loaded. It needs the internet.'
              : 'Loading the forecast…'}
      </p>
      {assessment && assessment.factors.length > 0 && (
        <Numbers columns={2} of={Object.fromEntries(assessment.factors.map(({ label, verdict, detail }) => [
          label, <StatusBadge kind={VERDICT[verdict].kind} label={detail} />,
        ]))} />
      )}
    </section>
  )
}
