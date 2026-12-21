import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { expandWeatherCities } from './weatherPreview'

describe('expandWeatherCities', () => {
	it('flattens cities JSON into per-region template keys', () => {
		const cities = JSON.stringify([
			{ region: 'ba', name: 'BRATISLAVA', temp: '4', delay: 200, condition: 'sunny' },
			{ region: 'MM', name: 'B. BYSTRICA', temp: '0', image: 'cloudy' }
		])
		assert.deepEqual(expandWeatherCities(cities), {
			BA_temp: '4',
			BA_name: 'BRATISLAVA',
			BA_delay: 200,
			BA_img: 'sunny',
			BB_temp: '0',
			BB_name: 'B. BYSTRICA',
			BB_img: 'cloudy'
		})
	})

	it('returns nothing for empty or invalid input', () => {
		for (const value of [undefined, '', 'not json', '{}', JSON.stringify([{ temp: 3 }])]) {
			assert.deepEqual(expandWeatherCities(value), {})
		}
	})
})
