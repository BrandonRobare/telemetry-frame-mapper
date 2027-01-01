// level: component; area: coverage-planning
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, screen } from '@testing-library/react'
import WeatherAdvisorPanel from './WeatherAdvisorPanel'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

const forecast = (gusts: number) => ({
  hourly: {
    time: ['2026-06-01T10:00'], temperature_2m: [65], precipitation_probability: [0], wind_speed_10m: [5], wind_gusts_10m: [gusts],
  },
})

it('waits for an area', () => {
  renderWithQuery(<WeatherAdvisorPanel lat={null} lon={null} />)
  expect(screen.getByText('Known once the area is drawn.')).toBeTruthy()
})

it.each([[8, 'Good to fly', false], [60, 'Do not fly', true]])('with gusts of %d mph it says "%s"', async (gusts, verdict, named) => {
  mockApi(() => jsonResponse(forecast(gusts)))
  renderWithQuery(<WeatherAdvisorPanel lat={40} lon={-81} />)
  expect(await screen.findByText(verdict)).toBeTruthy()
  expect(!!screen.queryByText('Wind gusts')).toBe(named)
})

it('says when the forecast could not be loaded', async () => {
  mockApi(() => jsonResponse({}, 404))
  renderWithQuery(<WeatherAdvisorPanel lat={40} lon={-81} />)
  expect(await screen.findByText(/could not be loaded/, {}, { timeout: 4000 })).toBeTruthy()
})
