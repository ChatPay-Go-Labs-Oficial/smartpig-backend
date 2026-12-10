import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsDateString,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

/** Filtros da leitura do registro. Os mais recentes primeiro. */
export class ListAdminActionsDto {
  @ApiProperty({
    description: 'Trecho da rota (ex.: /admin/ramp/capabilities).',
    required: false,
  })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  route?: string;

  @ApiProperty({
    description: 'Trecho do alvo (ex.: BR/deposit ou o id de um porquinho).',
    required: false,
  })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  target?: string;

  @ApiProperty({ description: 'Trecho do nome de quem fez.', required: false })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  actor?: string;

  @ApiProperty({ description: 'Desde (ISO 8601).', required: false })
  @IsOptional()
  @IsDateString()
  since?: string;

  @ApiProperty({ description: 'Até (ISO 8601).', required: false })
  @IsOptional()
  @IsDateString()
  until?: string;

  @ApiProperty({
    description: 'Quantos, de 1 a 200 (50 se vazio).',
    required: false,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;
}
